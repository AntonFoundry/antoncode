/** Human-facing `/btw` sidecar question command. */
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { CommandDefinitionId } from '@deepseek-ai/dsh-commands/brand'
import type { CommandInvocation } from '@deepseek-ai/dsh-commands'
import type { CommandResult } from '@deepseek-ai/dsh-commands/types'
import type { Agent, AgentOptions, ModelSelection } from '@deepseek-ai/dsh-agent'
import { hasSubjectOverlap } from './relevance.ts'
import type { LlmCallConfig } from '@deepseek-ai/dsh-llm'
import { LlmError, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { SubagentActivation } from '@deepseek-ai/dsh-subagent'
import { en } from './messages.ts'

export const name = 'command-btw'
export const inject = ['commands', 'subagents', 'llm']

/** Routing candidate ordered from least to greatest configured cost. */
export interface BtwRoute {
  /** LLM provider that admits the candidate model. */
  readonly provider: string
  /** Model identifier on the configured provider. */
  readonly model: string
  /** Optional reasoning effort to request for this candidate. */
  readonly reasoningEffort?: string
}

/** Command configuration. Route order is the deployment's cost policy. */
export interface Config {
  /** Candidate routes in ascending deployment-defined cost order. */
  readonly routes: BtwRoute[]
  /** Policy when no configured route can admit the question. */
  readonly fallback: 'inherit-parent' | 'error'
  /** Subagent provider for a child with a fresh Session. */
  readonly spawnProvider: string
  /** Subagent provider that inherits completed parent turns. */
  readonly forkProvider: string
  /** Maximum managed sidecar nesting depth. */
  readonly maxDepth: number
  /** Display and catalog label for the sidecar child. */
  readonly label: string
}

export const Config: z<Config> = z.object({
  routes: z.array(z.object({
    provider: z.string().min(1),
    model: z.string().min(1),
    reasoningEffort: z.string().min(1),
  })).default([]),
  fallback: z.union(['inherit-parent', 'error']).default('inherit-parent'),
  spawnProvider: z.string().min(1).default('spawn'),
  forkProvider: z.string().min(1).default('fork'),
  maxDepth: z.number().step(1).min(1).default(1),
  label: z.string().min(1).default(en.label),
})

/** Optional context-memory capability used to classify a side question. */
interface ContextRelationService {
  /**
   * Classify one question against the parent Agent's live context.
   * @param request - parent identity, question, and caller-owned cancellation.
   * @returns whether the child should inherit completed-turn context.
   */
  classify(request: { readonly agent: Agent; readonly query: string; readonly signal: AbortSignal }): Promise<'related' | 'unrelated'>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Optional relation classifier; `/btw` uses lexical recent-user-message overlap when absent. */
    contextRelation?: ContextRelationService
  }
}

/** Expected command rejection that the handler renders rather than propagates. */
class BtwCommandError extends Error {}

function parentRoute(agent: Agent): ModelSelection | undefined {
  const model = agent.model.current()
  return model === undefined ? undefined : { ...model }
}

function routeConfig(route: BtwRoute): LlmCallConfig {
  return {
    provider: route.provider,
    model: route.model,
    ...(route.reasoningEffort === undefined ? {} : { reasoningEffort: ReasoningEffortId(route.reasoningEffort) }),
  }
}

function unavailable(error: unknown): boolean {
  return error instanceof LlmError && ['NO_ADAPTER', 'MODEL_UNAVAILABLE', 'MISSING_CREDENTIAL', 'INVALID_CREDENTIAL'].includes(error.code)
}

async function chooseRoute(ctx: Context, invocation: CommandInvocation, config: Config): Promise<AgentOptions | undefined> {
  const llm = ctx.get('llm')
  if (llm === undefined) throw new Error(en.missingLlm)
  for (const route of config.routes) {
    invocation.signal.throwIfAborted()
    const admission = llm.captureCallConfigAdmission(route.provider)
    try {
      const resolved = await admission.resolve(routeConfig(route), invocation.signal)
      admission.assertCurrent()
      return {
        provider: resolved.provider,
        model: resolved.model,
        ...(resolved.reasoningEffort === undefined ? {} : { reasoningEffort: resolved.reasoningEffort }),
        ...(resolved.maxTokens === undefined ? {} : { maxTokens: resolved.maxTokens }),
      }
    } catch (error: unknown) {
      if (!unavailable(error)) throw error
    }
  }
  if (config.fallback === 'error') throw new BtwCommandError(en.unavailableRoute)
  const inherited = parentRoute(invocation.agent)
  if (inherited === undefined) throw new BtwCommandError(en.unavailableParentRoute)
  return inherited
}

function classifyRelation(ctx: Context, invocation: CommandInvocation, question: string): Promise<'related' | 'unrelated'> {
  const relation = ctx.get('contextRelation')
  if (relation !== undefined) return relation.classify({ agent: invocation.agent, query: question, signal: invocation.signal })
  const recent = invocation.agent.session.deriveMessages().slice(-20).flatMap((message) => {
    if (message.role !== 'user') return []
    return message.content.flatMap(block => block.type === 'text' ? [block.text] : [])
  })
  return Promise.resolve(hasSubjectOverlap(question, recent) ? 'related' : 'unrelated')
}

/** Start a sidecar child and return immediately after its inbox accepts the question. */
async function executeBtw(
  ctx: Context,
  invocation: CommandInvocation,
  config: Config,
  active: Set<SubagentActivation>,
): Promise<CommandResult> {
  const question = invocation.rawInput.trim()
  if (question.length === 0) return { kind: 'error', text: en.usage }
  try {
    const relation = await classifyRelation(ctx, invocation, question)
    const agentOptions = await chooseRoute(ctx, invocation, config)
    const provider = relation === 'related' ? config.forkProvider : config.spawnProvider
    const activation = await ctx.subagents.startActivation({
      provider,
      label: config.label,
      request: {
        parent: invocation.agent,
        prompt: [{ type: 'text', text: question }],
        ...(agentOptions === undefined ? {} : { agentOptions }),
        maxDepth: config.maxDepth,
      },
      signal: invocation.signal,
      delivery: 'caller',
    })
    active.add(activation)
    const disposeOnAbort = (): void => {
      active.delete(activation)
      void activation.dispose().catch((error: unknown) => {
        ctx.logger.warn(`command-btw: child "${activation.childId}" cancellation failed: ${String(error)}`)
      })
    }
    invocation.signal.addEventListener('abort', disposeOnAbort, { once: true })
    if (invocation.signal.aborted) disposeOnAbort()
    void activation.result.then(
      () => { active.delete(activation); invocation.signal.removeEventListener('abort', disposeOnAbort) },
      (error: unknown) => {
        active.delete(activation)
        invocation.signal.removeEventListener('abort', disposeOnAbort)
        ctx.logger.warn(`command-btw: child "${activation.childId}" failed: ${String(error)}`)
      },
    )
    return {
      kind: 'success',
      meta: {
        kind: 'btw',
        parentSessionId: invocation.agent.id,
        childSessionId: activation.childId,
        mode: 'continuable',
        relation,
      },
    }
  } catch (error: unknown) {
    if (error instanceof BtwCommandError) return { kind: 'error', text: error.message }
    throw error
  }
}

/** Register `/btw` with a disposal drain for pending sidecars. */
export function apply(ctx: Context, config: Config): void {
  const active = new Set<SubagentActivation>()
  const handler = (invocation: CommandInvocation): Promise<CommandResult> => executeBtw(ctx, invocation, config, active)
  ctx.effect(function* () {
    yield async () => {
      await Promise.allSettled([...active].map(activation => activation.dispose()))
    }
    yield ctx.commands.register({
      definitionId: CommandDefinitionId('@deepseek-ai/dsh-command-btw'),
      name: 'btw',
      description: en.description,
      input: { hint: en.inputHint },
      handler,
    })
  }, 'command-btw lifecycle')
}
