/** Explicit-source capability synthesis through an owned, persisted Agent Session. No network acquisition. @module */
import { randomUUID } from 'node:crypto'
import { open, rename, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { withFileLock } from '@deepseek-ai/dsh-atomic-write'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import { NativeToolExecutor } from '@deepseek-ai/dsh-tool-executor-native'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-system-prompt'
import { parseResearchEntries, prepareResearchInput, ResearchError, validateResearchLimits } from './research-data.ts'
import type { ResearchDatasheet, ResearchLimits, ResearchRoute, ResearchSource, ResearchedEntry } from './research-data.ts'
export type { ResearchDatasheet, ResearchLimits, ResearchRoute, ResearchSource } from './research-data.ts'
export { prepareResearchInput } from './research-data.ts'

/** Explicit settings; research writes only $DSH_HOME/model-intel-research.json. Disabling prevents Agent creation and writes. */
export interface ResearchRefreshOptions {
  readonly enabled: boolean
  readonly route: ResearchRoute
  readonly limits: ResearchLimits
  /** Synchronous, fresh approved-route read; called at start, before every model request and immediately before rename. */
  readonly approvedRoutes: () => readonly ResearchRoute[]
}

/**
 * Single-flight owner for explicitly requested research; no timer or work starts at construction.
 * The creator must await close during teardown before releasing dependent services.
 * Failures propagate to the caller, which owns visible reporting. Successful writes are atomic
 * process-visible replacements, not a crash-durable directory transaction. Source truth and
 * factual scores remain advisory; validation establishes references, not factual correctness.
 * A same-host cross-process writer lock covers the entire run; competing writers fail before Agent creation.
 */
export class CapabilityResearchRefresh {
  private active: { readonly controller: AbortController; readonly promise: Promise<ResearchDatasheet> } | undefined
  private closed = false

  constructor(private readonly ctx: Context, private readonly options: ResearchRefreshOptions) {
    validateResearchLimits(options.limits)
    if (options.enabled && (!options.route.provider.trim() || !options.route.model.trim())) throw new ResearchError('CONFIG', 'Enabled research requires an explicit provider and model')
  }

  /**
   * Synthesize supplied evidence once. No retry or acquisition is hidden in this method.
   * @param sources - explicitly supplied documents; content and labels enter ordinary logged user input.
   * @param signal - optional cancellation; omission runs until completion or the configured deadline.
   * @param targets - exact approved routes to assess; omission assesses the entire approved list as before.
   * @returns the committed sidecar after Agent teardown and the final durability barrier.
   * @throws ResearchError for expected refusals; persistence, lifecycle and filesystem errors propagate without replacement.
   */
  refresh(sources: readonly ResearchSource[], signal?: AbortSignal, targets?: readonly ResearchRoute[]): Promise<ResearchDatasheet> {
    if (!this.options.enabled) return Promise.reject(new ResearchError('DISABLED', 'Capability research is disabled'))
    if (this.closed) return Promise.reject(new ResearchError('CLOSED', 'Capability research is closed'))
    if (this.active !== undefined) return Promise.reject(new ResearchError('BUSY', 'A capability research refresh is already running'))
    const detachedTargets = targets?.map(({ provider, model }) => ({ provider, model }))
    const controller = new AbortController()
    const relay = (): void => { controller.abort(signal?.reason) }
    signal?.addEventListener('abort', relay, { once: true })
    if (signal?.aborted) relay()
    const timer = setTimeout(() => { controller.abort(new ResearchError('ABORTED', 'Capability research deadline exceeded')) }, this.options.limits.timeoutMs)
    const target = dshHomePath('model-intel-research.json')
    const promise = withFileLock(target, () => this.run(sources, controller.signal, target, detachedTargets), {
      signal: controller.signal, waitMs: 0,
    }).finally(() => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', relay)
      this.active = undefined
    })
    this.active = { controller, promise }
    return promise
  }

  /**
   * Prevent further work, cancel the current operation, and await its Agent, persistence and file cleanup.
   * @returns completion after the active operation settles; its failure remains observable on refresh's promise.
   */
  async close(): Promise<void> {
    this.closed = true
    const active = this.active
    if (active === undefined) return
    active.controller.abort(new ResearchError('ABORTED', 'Capability research owner closed'))
    try { await active.promise } catch (_error: unknown) {
      // The requesting caller owns the operation failure; close owns quiescence only.
    }
  }

  private async run(
    sources: readonly ResearchSource[], signal: AbortSignal, target: string, targets?: readonly ResearchRoute[],
  ): Promise<ResearchDatasheet> {
    signal.throwIfAborted()
    const { limits, route } = this.options
    const approved = this.options.approvedRoutes()
    const input = prepareResearchInput(sources, targets ?? approved, limits, Date.now())
    this.assertApproved([route, ...input.routes], approved)
    const agents = this.ctx.get('agents')
    const sessions = this.ctx.get('sessions')
    const persistence = this.ctx.get('sessionPersistence')
    if (agents === undefined || sessions === undefined || persistence === undefined || this.ctx.get('tools') === undefined || this.ctx.get('systemPrompt') === undefined) {
      throw new ResearchError('UNAVAILABLE', 'Capability research requires agents, tools, system prompt and Session persistence')
    }
    const sessionId = SessionId(`model-intel-research-${randomUUID()}`)
    let captured: ResearchedEntry[] | undefined
    const outputState = { exceeded: false }
    let requests = 0
    let streamBytes = 0
    let admittedMessages: string | undefined
    const failures: unknown[] = []
    const staged = new Map<ToolExecution, ResearchedEntry[]>()
    const handle = await agents.create({
      sessionId,
      agentOptions: { provider: route.provider, model: route.model, maxTokens: limits.maxOutputTokens },
      signal,
      setup: (agentCtx, agent) => {
        agentCtx.tools.restrict({ allow: [] })
        agentCtx.tools.setExecutor(new NativeToolExecutor(agentCtx, () => 1))
        agentCtx.tools.guard(exec => exec.name !== 'capability_research_submit' || exec.agent !== agent || captured !== undefined || signal.aborted
          ? 'Capability research permits only one final assessment submission.' : undefined)
        agentCtx.tools.register({
          name: 'capability_research_submit',
          description: 'Submit final capability assessments grounded in the supplied evidence. Cite exact source URLs; omit unsupported routes and scores.',
          parameters: {
            type: 'object', additionalProperties: false, required: ['entries'],
            properties: { entries: { type: 'array', minItems: 1, maxItems: limits.maxEntries, items: {
              type: 'object', additionalProperties: false, required: ['provider', 'model', 'sources'],
              properties: {
                provider: { type: 'string' }, model: { type: 'string' },
                reasoning: { type: 'number', minimum: 0, maximum: 100 }, coding: { type: 'number', minimum: 0, maximum: 100 },
                agentic: { type: 'number', minimum: 0, maximum: 100 }, speed: { type: 'number', minimum: 0, maximum: 100 },
                notes: { type: 'string' },
                sources: { type: 'array', minItems: 1, maxItems: limits.maxSources, items: { type: 'string' } },
              },
            } } },
          },
          output: {
            schema: { type: 'object', additionalProperties: false, required: ['recorded'], properties: { recorded: { type: 'boolean', const: true } } },
            render: () => [{ type: 'text', text: 'Capability assessment recorded for validation.' }],
          },
          execute: (args, exec) => {
            signal.throwIfAborted()
            const entries = parseResearchEntries(args, input.routes, input.sources, limits)
            staged.set(exec, entries)
            exec.concludeTurn()
            return Promise.resolve({ recorded: true })
          },
        })
        agentCtx.on('tools/result', (exec, result) => {
          const entries = staged.get(exec)
          staged.delete(exec)
          if (!result.isError && exec.parent === undefined && entries !== undefined) captured = entries
        })
        agentCtx.on('agent/pre-step', (_payload, next) => captured !== undefined || outputState.exceeded || signal.aborted
          ? Promise.resolve({ kind: 'reject' as const }) : next())
        agentCtx.on('agent/error', ({ error }) => { failures.push(error) })
        agentCtx.on('agent/request-prepared', async ({ provider, model, messages }) => {
          signal.throwIfAborted()
          if (++requests > limits.maxSteps) throw new ResearchError('OUTPUT', 'Capability research model request limit exceeded')
          if (provider !== route.provider || model !== route.model) throw new ResearchError('OUTPUT', 'Capability research route changed during the run')
          this.assertApproved([route, ...input.routes], this.options.approvedRoutes())
          admittedMessages = JSON.stringify(messages)
          const requestBytes = Buffer.byteLength(JSON.stringify({ messages, header: agent.session.requestHeader() }))
          if (requestBytes > limits.maxInputBytes) throw new ResearchError('INPUT', 'The complete research request exceeds maxInputBytes')
          // This serial event follows system/user/header admission; flush is the durability barrier.
          if (!await sessions.flush(agent.session)) throw new ResearchError('UNAVAILABLE', 'No Session durability listener participated')
          if (this.ctx.get('sessionPersistence')?.identity !== persistence.identity) throw new ResearchError('UNAVAILABLE', 'Session persistence changed during research')
          signal.throwIfAborted()
          this.assertApproved([route, ...input.routes], this.options.approvedRoutes())
        })
        agentCtx.on('llm/stream', (request, next) => {
          if (request.sessionId !== sessionId) return next()
          const verify = async (): Promise<void> => {
            signal.throwIfAborted()
            if (request.provider !== route.provider || request.model !== route.model) throw new ResearchError('OUTPUT', 'Capability research route changed during the run')
            if (JSON.stringify(request.messages) !== admittedMessages) throw new ResearchError('INPUT', 'The research request changed after admission')
            if (Buffer.byteLength(JSON.stringify(request)) > limits.maxInputBytes) throw new ResearchError('INPUT', 'The complete research request exceeds maxInputBytes')
            const eventCount = agent.session.seq
            if (!await sessions.flush(agent.session)) throw new ResearchError('UNAVAILABLE', 'No Session durability listener participated')
            const reader = await persistence.open(sessionId, 'read', { signal })
            try {
              const stored = await reader.read()
              const persistedSession = Session.create(sessionId, stored.events, reader.header)
              if (stored.events.length !== eventCount
                || JSON.stringify(persistedSession.deriveMessages()) !== JSON.stringify(request.messages)
                || JSON.stringify(persistedSession.requestHeader()) !== JSON.stringify(agent.session.requestHeader())
                || !stored.events.some(event => event.type === 'user/message')
                || !stored.events.some(event => event.type === 'request/header')) {
                throw new ResearchError('UNAVAILABLE', 'The research request is not present in persisted Session events')
              }
            } finally { await reader.close() }
            if (this.ctx.get('sessionPersistence')?.identity !== persistence.identity) throw new ResearchError('UNAVAILABLE', 'Session persistence changed during research')
            if (agent.session.seq !== eventCount
              || JSON.stringify(request.messages) !== JSON.stringify(agent.session.deriveMessages())) {
              throw new ResearchError('INPUT', 'The research request changed during persistence verification')
            }
          }
          const assertApproved = (): void => {
            signal.throwIfAborted()
            this.assertApproved([route, ...input.routes], this.options.approvedRoutes())
          }
          return (async function* () {
            await verify()
            assertApproved()
            for await (const chunk of next()) {
              streamBytes += Buffer.byteLength(JSON.stringify(chunk))
              if (streamBytes > limits.maxOutputBytes) {
                outputState.exceeded = true
                throw new ResearchError('OUTPUT', 'Capability research output byte limit exceeded')
              }
              yield chunk
            }
          })()
        })
      },
    })
    const abortAgent = (): void => { handle.agent.cancel({ kind: 'hook', reason: 'Capability research cancelled' }) }
    signal.addEventListener('abort', abortAgent, { once: true })
    try {
      signal.throwIfAborted()
      // Persist an inspectable identity even if cancellation arrives before the first request.
      if (!await sessions.flush(handle.agent.session)) throw new ResearchError('UNAVAILABLE', 'No Session durability listener participated')
      signal.throwIfAborted()
      handle.agent.followup(createUserMessage({ content: [{ type: 'text', text: input.prompt }], source: { kind: 'user' } }))
      await handle.agent.whenIdle()
      signal.throwIfAborted()
      if (failures.length > 0) throw failures[0]
      if (outputState.exceeded) throw new ResearchError('OUTPUT', 'Capability research output byte limit exceeded')
      if (captured === undefined) throw new ResearchError('NO_RESULT', 'Research ended without an accepted capability assessment; the previous sidecar is unchanged')
      if (!await sessions.flush(handle.agent.session)) throw new ResearchError('UNAVAILABLE', 'No Session durability listener participated')
    } catch (error: unknown) {
      if (!failures.includes(error)) failures.push(error)
    } finally {
      signal.removeEventListener('abort', abortAgent)
      // Close drains final turn/tool events before a file can be committed.
      try { await handle.dispose() } catch (error: unknown) { failures.push(error) }
    }
    if (failures.length > 0) throw new AggregateError(failures, 'Capability research failed; the previous sidecar is unchanged')
    signal.throwIfAborted()
    const finalCount = handle.agent.session.seq
    const reader = await persistence.open(sessionId, 'read', { signal })
    try {
      const stored = await reader.read(undefined, undefined, { signal })
      const persistedSession = Session.create(sessionId, stored.events, reader.header)
      const submission = stored.events.findLast(event => event.type === 'tool/call' && event.data.name === 'capability_research_submit')
      if (reader.id !== sessionId || stored.events.length !== finalCount
        || JSON.stringify(persistedSession.deriveMessages()) !== JSON.stringify(handle.agent.session.deriveMessages())
        || JSON.stringify(persistedSession.requestHeader()) !== JSON.stringify(handle.agent.session.requestHeader())
        || submission?.type !== 'tool/call'
        || !stored.events.some(event => event.type === 'tool/result' && event.data.message.toolCallId === submission.data.callId && !event.data.message.isError)
        || !stored.events.some(event => event.type === 'turn/end' && event.data.turn === submission.data.turn && event.seq > submission.seq)) {
        throw new ResearchError('UNAVAILABLE', 'The completed research result is not present in persisted Session events')
      }
    } finally { await reader.close() }
    signal.throwIfAborted()
    if (handle.agent.session.seq !== finalCount || this.ctx.get('sessionPersistence')?.identity !== persistence.identity) {
      throw new ResearchError('UNAVAILABLE', 'Session persistence changed after research completion')
    }
    if (captured === undefined) throw new ResearchError('NO_RESULT', 'Research did not capture a result')
    const entries = captured
    const document: ResearchDatasheet = {
      version: 1, fetchedAt: new Date().toISOString(), sessionId, researchRoute: { ...route },
      sources: input.sources.map(({ url, fetchedAt }) => ({ url, fetchedAt })), entries,
    }
    const encoded = `${JSON.stringify(document, null, 2)}\n`
    if (Buffer.byteLength(encoded) > limits.maxOutputBytes) throw new ResearchError('OUTPUT', 'The complete research sidecar exceeds maxOutputBytes')
    await replaceResearchSidecar(target, encoded, () => {
      signal.throwIfAborted()
      if (this.closed) throw new ResearchError('CLOSED', 'Capability research owner closed')
      if (handle.agent.session.seq !== finalCount || this.ctx.get('sessionPersistence')?.identity !== persistence.identity) {
        throw new ResearchError('UNAVAILABLE', 'Session persistence changed before sidecar replacement')
      }
      this.assertApproved([route, ...input.routes], this.options.approvedRoutes())
      prepareResearchInput(input.sources, input.routes, limits, Date.now())
    })
    return document
  }

  private assertApproved(routes: readonly ResearchRoute[], approved: readonly ResearchRoute[]): void {
    if (routes.some(route => !approved.some(candidate => route.provider === candidate.provider && route.model === candidate.model))) {
      throw new ResearchError('INPUT', 'A research or assessed model route is no longer approved')
    }
  }
}

/**
 * Prepare an owner-only sibling file, sync it, revalidate and atomically rename it.
 * Cancellation before rename preserves the previous file. Once rename is dispatched it is
 * the commit point and cancellation cannot roll it back. No fallible work follows a successful rename.
 * @param target - absolute sidecar file path with an existing parent directory.
 * @param encoded - complete validated serialized document, including its trailing newline.
 * @param beforeCommit - synchronous final liveness/approval validation, immediately before rename.
 * @returns after replacement or rejection and removal of the owned temporary file.
 */
export async function replaceResearchSidecar(target: string, encoded: string, beforeCommit: () => void): Promise<void> {
  const temporary = join(dirname(target), `.model-intel-research-${randomUUID()}.tmp`)
  const file = await open(temporary, 'wx', 0o600)
  let committed = false
  const failures: unknown[] = []
  try {
    try {
      await file.writeFile(encoded, 'utf8')
      await file.sync()
    } catch (error: unknown) { failures.push(error) } finally {
      try { await file.close() } catch (error: unknown) { failures.push(error) }
    }
    if (failures.length > 0) throw new AggregateError(failures, 'Research sidecar preparation failed')
    beforeCommit()
    await rename(temporary, target)
    committed = true
  } catch (error: unknown) {
    failures.push(error)
  } finally {
    if (!committed) {
      try { await unlink(temporary) } catch (error: unknown) { failures.push(error) }
    }
  }
  if (failures.length === 1) throw failures[0]
  if (failures.length > 1) throw new AggregateError(failures, 'Research sidecar replacement failed; the previous sidecar is unchanged')
}
