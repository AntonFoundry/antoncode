/**
 * Provider-routed model-request retry policy on the agent loop's request
 * recovery extension point. Each scheduled retry is durable before its cancellable wait.
 *
 * @module @deepseek-ai/dsh-llm-retry
 */

import { randomUUID } from 'node:crypto'
import type { Context, Events } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { z as zod } from 'zod'
import type { Agent, RequestErrorAction } from '@deepseek-ai/dsh-agent'
import type { LlmFailure, ResolvedRetryPolicy } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-session-projection'
import { RetryId } from './brand.ts'
import type { LlmRetryEventData } from './types.ts'
import { installFailover } from './failover.ts'
import { resolveFailoverConfig, type FailoverConfig } from './failover-config.ts'

export type { LlmRetryEventData, LlmRetryStartedEventData } from './types.ts'
export { RetryId } from './brand.ts'

export const name = 'llm-retry'
export const inject = ['agents', 'sessionProjections']

/** Host recovery settings; providers continue to own same-route `retryPolicy`. */
export interface Config {
  /** Optional ordered route recovery; omission disables automatic failover. */
  failover?: FailoverConfig
}

/** Runtime schema for Host recovery settings and ordered exact route chains. */
export const Config = z.object({
  failover: z.object({
    enabled: z.boolean().default(false),
    chains: z.array(z.object({
      primary: z.object({ provider: z.string().required(), model: z.string().required() }).required(),
      fallbacks: z.array(z.object({ provider: z.string().required(), model: z.string().required() })).min(1).max(32).required(),
    })).max(64).default([]),
    cooldownMs: z.number().step(1).min(1).max(2_147_483_647).default(300_000),
    sameRouteRetries: z.number().step(1).min(0).max(10).default(1),
    retryDelayMs: z.number().step(1).min(1).max(60_000).default(500),
    maxAttempts: z.number().step(1).min(1).max(64).default(8),
    maxElapsedMs: z.number().step(1).min(1).max(2_147_483_647).default(120_000),
    contextHeadroomTokens: z.number().step(1).min(0).max(1_000_000).default(8192),
  }),
})

function validateConfig(config: Config): void {
  const [key] = Object.keys(config).filter(key => key !== 'failover')
  if (key === undefined) return
  if (key === 'retryPolicy') {
    throw new Error('llm-retry: retryPolicy belongs under each provider configuration')
  }
  throw new Error(`llm-retry: unknown key "${key}"`)
}

/** Non-serializable hooks used to make timing policy deterministic in tests. */
export interface RetryInternals {
  /** Random sample in the inclusive zero-to-one range used for jitter. */
  random?: () => number
}

type DownstreamOutcome =
  | { readonly type: 'decision'; readonly decision: RequestErrorAction }
  | { readonly type: 'error'; readonly error: unknown }

async function settleDownstream(
  next: () => Promise<RequestErrorAction>,
): Promise<DownstreamOutcome> {
  try {
    return { type: 'decision', decision: await next() }
  } catch (error: unknown) {
    return { type: 'error', error }
  }
}

function localDelay(config: ResolvedRetryPolicy, retry: number, random: () => number): number {
  const exponent = Math.min(retry - 1, 1024)
  const exponential = Math.min(config.initialDelayMs * 2 ** exponent, config.maxDelayMs)
  const jitter = 1 - config.jitterRatio + 2 * config.jitterRatio * random()
  return Math.min(exponential * jitter, config.maxDelayMs)
}

function retryPolicyKey(policy: ResolvedRetryPolicy): string {
  return policy.mode === 'always'
    ? JSON.stringify([policy.mode, policy.initialDelayMs, policy.maxDelayMs, policy.jitterRatio])
    : JSON.stringify([
      policy.mode,
      policy.maxRetries,
      [...policy.retryableCodes].sort(),
      policy.initialDelayMs,
      policy.maxDelayMs,
      policy.jitterRatio,
    ])
}

function retryStateKey(provider: string, policyKey: string): string {
  return JSON.stringify([provider, policyKey])
}

function cancellableDelay(delayMs: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false)
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve(true)
    }, delayMs)
    function onAbort(): void {
      clearTimeout(timer)
      resolve(false)
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

interface RetryStateEntry {
  retry: number
  retryId: RetryId
  startedAt: number
}

type LlmRetryState = Record<string, RetryStateEntry>

// The cast bridges the branded retry id, which Zod cannot express directly.
const llmRetryStateSchema: zod.ZodType<LlmRetryState> = zod.record(zod.string(), zod.object({
  retry: zod.number().int().nonnegative(),
  retryId: zod.string(),
  startedAt: zod.number().nonnegative(),
})) as unknown as zod.ZodType<LlmRetryState>

/**
 * Install provider-routed normal or unbounded request recovery.
 * Recovery admitted during activation awaits projection registration. A
 * registration failure propagates; cancellation or disposal suppresses retries.
 * @param ctx - plugin context that owns the listener and active waits.
 * @param config - empty executor config; provider registrations own policy.
 * @param internals - non-serializable deterministic hooks for tests.
 * @returns when recovery listeners and their projection are ready.
 */
export async function apply(ctx: Context, config: Config = {}, internals: RetryInternals = {}): Promise<void> {
  validateConfig(config)
  const failoverConfig = resolveFailoverConfig(config.failover)
  if (failoverConfig.enabled && ctx.get('llm') === undefined) {
    throw new Error('llm-retry: enabled failover requires the llm service')
  }
  const projectionReady = ctx.sessionProjections.register({
    key: 'llmRetry',
    stateVersion: 2,
    stateSchema: llmRetryStateSchema,
    init: () => ({}),
    apply: (state, event) => {
      if (event.type === 'step/start' || event.type === 'turn/end') return {}
      if (event.type !== 'llm/retry') return state
      const key = retryStateKey(event.data.provider, event.data.policyKey)
      const entry = state[key]
      if (entry?.retry === event.data.retry && entry.retryId === event.data.retryId) return state
      return { ...state, [key]: {
        retry: event.data.retry,
        retryId: event.data.retryId,
        startedAt: entry?.retryId === event.data.retryId ? entry.startedAt : event.time,
      } }
    },
  })
  const random = internals.random ?? Math.random
  const lifetime = new AbortController()
  const active = new Set<Promise<RequestErrorAction>>()
  const failoverReady = failoverConfig.enabled
    ? installFailover(ctx, failoverConfig, lifetime.signal, cancellableDelay, random)
    : undefined

  function track(operation: Promise<RequestErrorAction>): Promise<RequestErrorAction> {
    const tracked = operation.finally(() => active.delete(tracked))
    active.add(tracked)
    return tracked
  }

  async function backoff(
    agent: Agent,
    turn: number,
    step: number,
    failure: LlmFailure,
    provider: string,
    policy: ResolvedRetryPolicy,
    policyKey: string,
    retry: number,
    retryId: RetryId,
    delayMs: number,
    signal: AbortSignal,
    expiresAt?: number,
  ): Promise<RequestErrorAction> {
    const fusedSignal = AbortSignal.any([signal, lifetime.signal])
    const sessions = ctx.get('sessions')
    const eventData: LlmRetryEventData = policy.mode === 'normal'
      ? {
        retryId,
        turn,
        step,
        provider,
        mode: policy.mode,
        policyKey,
        retry,
        maxRetries: policy.maxRetries,
        delayMs,
        failure,
      }
      : {
        retryId,
        turn,
        step,
        provider,
        mode: policy.mode,
        policyKey,
        retry,
        delayMs,
        failure,
      }
    agent.session.append('llm/retry', eventData)
    if (agent.session.header.origin === 'subagent') {
      if (sessions === undefined || !await sessions.flush(agent.session)) {
        throw new Error('llm-retry: subagent retry cannot proceed without a session durability listener')
      }
      if (fusedSignal.aborted) return
    }
    if (expiresAt !== undefined && Date.now() + delayMs >= expiresAt) {
      throw new Error('llm-retry: subagent retry deadline expired during its durability checkpoint')
    }
    if (!await cancellableDelay(delayMs, fusedSignal)) return
    if (expiresAt !== undefined && Date.now() >= expiresAt) {
      throw new Error('llm-retry: subagent retry deadline expired during backoff')
    }
    agent.session.append('llm/retry-started', { retryId, turn, step, retry })
    if (agent.session.header.origin === 'subagent') {
      if (sessions === undefined || !await sessions.flush(agent.session)) {
        throw new Error('llm-retry: subagent retry cannot proceed without a session durability listener')
      }
      if (fusedSignal.aborted) return
    }
    return { kind: 'retry', ...expiresAt === undefined ? {} : { expiresAt } }
  }

  async function recover(
    { agent, turn, step, provider, failure, retryPolicy: policy, signal }: Parameters<Events['agent/request-error']>[0],
    next: () => Promise<RequestErrorAction>,
  ): Promise<RequestErrorAction> {
    if (policy === undefined) return next()
    // Child retries must not inherit a provider's unbounded or permanent-error policy.
    if (agent.session.header.origin === 'subagent'
      && (failure.status === 401 || failure.status === 403
        || !['EMPTY_RESPONSE', 'RATE_LIMIT', 'SERVER', 'OVERLOADED', 'TIMEOUT', 'TRANSPORT'].includes(failure.code))) {
      return next()
    }
    const llmRetryProjectionHandle = await projectionReady
    if (signal.aborted || ctx.fiber.uid === null || lifetime.signal.aborted) return
    if (policy.mode === 'always') {
      const fusedSignal = AbortSignal.any([signal, lifetime.signal])
      // The loop and plugin lifetime stay open until delegated recovery settles.
      // An abort then wins before the decision or fallback can mutate later state.
      const downstream = await settleDownstream(next)
      if (fusedSignal.aborted) return
      if (downstream.type === 'error') {
        ctx.logger.warn(
          `llm-retry: provider "${provider}" always policy ignored a downstream recovery failure: %o`,
          downstream.error,
        )
      }
      if (downstream.type === 'decision' && downstream.decision !== undefined) {
        return downstream.decision
      }
    } else if (!policy.retryableCodes.includes(failure.code)) {
      return next()
    }

    const policyKey = retryPolicyKey(policy)
    const retryState = llmRetryProjectionHandle.stateOf(agent.session)
    const previous = retryState[retryStateKey(provider, policyKey)]
    const previousRetry = previous?.retry ?? 0
    if (agent.session.header.origin === 'subagent' && previousRetry >= failoverConfig.maxAttempts - 1) return next()
    if (policy.mode === 'normal' && previousRetry >= policy.maxRetries) return next()
    const retry = previousRetry + 1
    const retryId = previous?.retryId ?? RetryId(randomUUID())
    let delayMs: number
    if (failure.providerRetryAfterMs !== undefined
      && Number.isFinite(failure.providerRetryAfterMs)
      && failure.providerRetryAfterMs > 0) {
      if (failure.providerRetryAfterMs > policy.maxDelayMs) {
        if (policy.mode === 'normal' || agent.session.header.origin === 'subagent') return next()
        delayMs = localDelay(policy, retry, random)
      } else {
        delayMs = failure.providerRetryAfterMs
      }
    } else {
      delayMs = localDelay(policy, retry, random)
    }

    const expiresAt = agent.session.header.origin === 'subagent'
      ? (previous?.startedAt ?? Date.now()) + failoverConfig.maxElapsedMs
      : undefined
    if (expiresAt !== undefined && Date.now() + delayMs >= expiresAt) return next()
    return backoff(agent, turn, step, failure, provider, policy, policyKey, retry, retryId, delayMs, signal, expiresAt)
  }

  const disposeListener = ctx.on('agent/request-error', (
    payload,
    next: () => Promise<RequestErrorAction>,
  ) => {
    // A waterfall may have captured this callback before its registration was
    // removed. Lifetime cancellation must prevent that stale callback from
    // entering a downstream policy after disposal.
    if (lifetime.signal.aborted) return Promise.resolve<RequestErrorAction>(undefined)
    return track((async () => {
      const failover = await failoverReady
      if (lifetime.signal.aborted || payload.signal.aborted) return
      const decision = await failover?.(payload)
      if (decision !== undefined) return decision
      if (AbortSignal.any([lifetime.signal, payload.signal]).aborted) return
      return recover(payload, next)
    })())
  })

  ctx.effect(() => async () => {
    disposeListener()
    lifetime.abort(new Error('llm-retry plugin disposed'))
    await Promise.allSettled([...active])
  }, 'llm-retry: abort and drain active recovery')
  await projectionReady
  await failoverReady
}
