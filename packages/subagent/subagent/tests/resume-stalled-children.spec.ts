import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent, TurnEndReason } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import * as SubagentSpawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import { liveConfig } from '../../../settings/settings/tests/live-config.ts'
import { textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import SubagentRuntime, { classifyChildTurns, SubagentError } from '../src/index.ts'
import type { ChildTurnVerdict, ResumeTreeOptions, SubagentResumeReport } from '../src/index.ts'
import { TestSessionQuery } from './test-session-query.ts'
import { mountWorkingDirectoryFixture } from './working-directory-fixture.ts'
import { loadStoredSession } from './persistence-helpers.ts'

let seq = 0
/** Build one minimal event of the two kinds the classifier reads, plus filler. */
function event(type: 'turn/start' | 'turn/end' | 'user/message', time: number, reason?: TurnEndReason): SessionEvent {
  seq += 1
  const data = type === 'turn/end' ? { turn: 1, reason } : { turn: 1 }
  return { type, seq: SessionSeq(seq), time, data } as unknown as SessionEvent
}

function end(reason: TurnEndReason, time = 200): SessionEvent[] {
  return [event('turn/start', 100), event('user/message', 150), event('turn/end', time, reason)]
}

describe('classifyChildTurns', () => {
  const stalled = (cause: string, since = 100): ChildTurnVerdict => ({ kind: 'stalled', cause, since } as ChildTurnVerdict)
  const settled = (reason: string): ChildTurnVerdict => ({ kind: 'settled', reason } as ChildTurnVerdict)

  it('leaves a child that never ran alone', () => {
    expect(classifyChildTurns([])).toEqual(settled('not-started'))
    expect(classifyChildTurns([event('user/message', 1)])).toEqual(settled('not-started'))
  })

  it('treats a log that ends inside a turn as stalled by the stopped host', () => {
    expect(classifyChildTurns([event('turn/start', 100), event('user/message', 150)])).toEqual(stalled('open-turn'))
  })

  it.each([
    [{ kind: 'completed' }, settled('completed')],
    [{ kind: 'blocked' }, settled('blocked')],
    [{ kind: 'forked' }, settled('forked')],
    [{ kind: 'aborted', reason: { kind: 'user' } }, settled('user-stopped')],
    [{ kind: 'aborted', reason: { kind: 'parent' } }, settled('parent-stopped')],
    [{ kind: 'aborted', reason: { kind: 'hook', reason: 'policy' } }, settled('hook-stopped')],
    [{ kind: 'aborted', reason: { kind: 'disposed' } }, stalled('disposed')],
    [{ kind: 'aborted', reason: { kind: 'legacy' } }, stalled('unattributed-cancel')],
    [{ kind: 'interrupted' }, stalled('interrupted')],
    [{ kind: 'max-tokens' }, stalled('max-tokens')],
    [{ kind: 'error', error: { message: 'boom', code: 'UNKNOWN' } }, stalled('error')],
  ] as [TurnEndReason, ChildTurnVerdict][])('classifies a turn ending %j', (reason, verdict) => {
    expect(classifyChildTurns(end(reason))).toEqual(verdict)
  })

  it('judges only the most recent turn', () => {
    const history = [...end({ kind: 'aborted', reason: { kind: 'user' } }), ...end({ kind: 'completed' }, 400)]
    expect(classifyChildTurns(history)).toEqual(settled('completed'))
    const retried = [...end({ kind: 'completed' }), ...end({ kind: 'error', error: { message: 'x', code: 'UNKNOWN' } }, 400)]
    expect(classifyChildTurns(retried)).toEqual(stalled('error'))
  })

  it('falls back to the closing event time when no turn start precedes the ending', () => {
    expect(classifyChildTurns([event('turn/end', 321, { kind: 'interrupted' })])).toEqual(stalled('interrupted', 321))
  })
})

/** Adapter steered by the text of the child's latest user message. */
class PromptAdapter extends LlmAdapter {
  readonly prompts: string[] = []
  /** Prompts whose model call stays open until the signal aborts. */
  readonly hangOn = new Set<string>()
  /** Prompts whose model call is open until the matching gate resolves. */
  readonly gates = new Map<string, PromiseWithResolvers<undefined>>()

  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    // The runtime appends its own context message after the prompt; the prompt is the last other user message.
    const texts = options.messages.filter(message => message.role === 'user')
      .map(message => message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join(''))
      .filter(candidate => !candidate.startsWith('Current runtime context'))
    const text = texts.at(-1) ?? ''
    this.prompts.push(text)
    if (text.startsWith('fail')) throw new Error('provider unavailable')
    const gate = this.gates.get(text)
    if (gate !== undefined) await gate.promise
    if (this.hangOn.has(text)) {
      await new Promise<void>((_resolve, reject) => {
        if (options.signal?.aborted) { reject(new Error('aborted')); return }
        options.signal?.addEventListener('abort', () => { reject(new Error('aborted')) }, { once: true })
      })
    }
    for (const chunk of textResponse(`answer to ${text}`)) yield chunk
  }
}

/** Reject with a non-Error value, which provider and persistence layers can throw. */
function rejectWith(reason: string): Promise<never> {
  // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- exercises the non-Error arm of failure reporting.
  return Promise.reject(reason)
}

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

const signal = new AbortController().signal

interface Booted {
  readonly ctx: Context
  readonly parent: Agent
  readonly adapter: PromptAdapter
  readonly root: string
}

/** Boot the continuable stack over JSONL persistence; the parent never takes model turns. */
async function boot(
  options: { root?: string; resumeOnRestart?: boolean; sessionQuery?: boolean; parent?: boolean } = {},
): Promise<Booted> {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  const root = options.root ?? mkdtempSync(join(tmpdir(), 'dsh-subagent-resume-'))
  const persistence = await ctx.plugin(JsonlSessionPersistence, { root })
  cleanups.push(async () => {
    await Promise.allSettled([ctx.fiber.dispose(), persistence.dispose()])
    if (options.root === undefined) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })
  await ctx.plugin(AgentLoop, { agents: [] })
  if (options.sessionQuery !== false) await ctx.plugin(TestSessionQuery)
  await mountWorkingDirectoryFixture(ctx)
  if (ctx.get('sessionProjections') === undefined) await ctx.plugin(SessionProjectionRegistry)
  await liveConfig(ctx, SubagentRuntime, {
    ...options.resumeOnRestart === undefined ? {} : { resumeOnRestart: options.resumeOnRestart },
  })
  await ctx.plugin(SubagentSpawn, { providerName: 'spawn' })
  const adapter = new PromptAdapter()
  ctx.llm.registerAdapter(['mock'], adapter)
  // Every child settlement wakes its parent; keep the parent out of the model.
  ctx.on('agent/pre-step', async ({ agent }, next) => agent.id === 'parent' ? { kind: 'reject' as const } : next())
  const parent = options.parent === false
    ? undefined as unknown as Agent
    : await ctx.agentLoop.create(SessionId('parent'), { provider: 'mock', model: 'mock' })
  return { ctx, parent, adapter, root }
}

function start(booted: Booted, prompt: string) {
  return booted.ctx.subagents.startActivation({
    provider: 'spawn',
    label: prompt,
    request: { prompt: [{ type: 'text' as const, text: prompt }], parent: booted.parent },
    signal,
    delivery: 'parent',
  })
}

/** Wait until the child's durable log shows a closed turn. */
async function settled(booted: Booted, childId: SessionId): Promise<readonly SessionEvent[]> {
  let events: readonly SessionEvent[] = []
  await vi.waitFor(async () => {
    events = (await loadStoredSession(booted.ctx.sessionPersistence, childId)).events
    expect(events.some(candidate => candidate.type === 'turn/end')).toBe(true)
  }, { timeout: 5_000 })
  return events
}

function continues(events: readonly SessionEvent[]): number {
  return events.filter(candidate => candidate.type === 'user/message'
    && candidate.data.content.some(block => block.type === 'text' && block.text === 'continue')).length
}

function resume(booted: Booted, options: ResumeTreeOptions = { scope: 'all-stalled' }): Promise<SubagentResumeReport> {
  return booted.ctx.subagents.resumeStalledChildren(booted.parent, options)
}

describe('resumeStalledChildren', () => {
  it('resumes only stalled children and leaves running, finished, and deliberately stopped ones alone', async () => {
    const booted = await boot()
    const { ctx, parent, adapter } = booted
    adapter.hangOn.add('hang by user')
    adapter.hangOn.add('hang by ancestor')
    adapter.hangOn.add('hang running')
    const finished = await start(booted, 'finish quickly')
    const failed = await start(booted, 'fail now')
    const byUser = await start(booted, 'hang by user')
    const byAncestor = await start(booted, 'hang by ancestor')
    const running = await start(booted, 'hang running')
    await vi.waitFor(() => { expect(adapter.prompts).toHaveLength(5) })
    ctx.subagents.interrupt(byUser.childId, { kind: 'user', parentSessionId: parent.id })
    ctx.subagents.interrupt(byAncestor.childId, { kind: 'ancestor', agent: parent })
    for (const child of [finished, failed, byUser, byAncestor]) await settled(booted, child.childId)

    const report = await resume(booted)

    expect(report.resumed).toEqual([failed.childId])
    expect(report.failed).toEqual([])
    const reasons = Object.fromEntries(report.skipped.map(entry => [entry.id, entry.reason]))
    expect(reasons).toEqual({
      [finished.childId]: 'completed',
      [byUser.childId]: 'user-stopped',
      [byAncestor.childId]: 'parent-stopped',
      [running.childId]: 'running',
    })
    await vi.waitFor(async () => {
      expect(continues((await loadStoredSession(ctx.sessionPersistence, failed.childId)).events)).toBe(1)
    })
    for (const child of [finished, byUser, byAncestor]) {
      expect(continues((await loadStoredSession(ctx.sessionPersistence, child.childId)).events)).toBe(0)
    }
  })

  it('is idempotent: repeated and overlapping passes never start a child twice', async () => {
    const booted = await boot()
    const { adapter } = booted
    const failed = await start(booted, 'fail now')
    await settled(booted, failed.childId)
    adapter.gates.set('continue', Promise.withResolvers<undefined>())

    const [first, second] = await Promise.all([resume(booted), resume(booted)])

    expect([...first.resumed, ...second.resumed]).toEqual([failed.childId])
    expect(second.skipped).toEqual([{ id: failed.childId, reason: 'running' }])
    adapter.gates.get('continue')!.resolve(undefined)
    await vi.waitFor(async () => {
      const events = (await loadStoredSession(booted.ctx.sessionPersistence, failed.childId)).events
      expect(events.at(-1)?.type).toBe('turn/end')
      expect(continues(events)).toBe(1)
    })
    const third = await resume(booted)
    expect(third.resumed).toEqual([])
    expect(third.skipped).toEqual([{ id: failed.childId, reason: 'completed' }])
    expect(adapter.prompts.filter(prompt => prompt === 'continue')).toHaveLength(1)
  })

  it('restart scope retries only turns a stopped host left behind and honors the age limit', async () => {
    const booted = await boot()
    const { ctx, adapter } = booted
    adapter.hangOn.add('hang until host stops')
    const failed = await start(booted, 'fail now')
    const hosted = await start(booted, 'hang until host stops')
    await vi.waitFor(() => { expect(adapter.prompts).toHaveLength(2) })
    ctx.agents.get(hosted.childId)!.cancel({ kind: 'disposed' }, { keepInbox: true })
    for (const child of [failed, hosted]) await settled(booted, child.childId)

    const tooOld = await resume(booted, { scope: 'host-stop', maxAgeMs: -1 })
    expect(tooOld.resumed).toEqual([])
    expect(tooOld.skipped).toEqual(expect.arrayContaining([
      { id: failed.childId, reason: 'not-host-stop' },
      { id: hosted.childId, reason: 'too-old' },
    ]))

    const report = await resume(booted, { scope: 'host-stop' })
    expect(report.resumed).toEqual([hosted.childId])
    expect(report.skipped).toEqual([{ id: failed.childId, reason: 'not-host-stop' }])
  })

  it('reports a child whose delivery fails and keeps resuming the rest', async () => {
    const booted = await boot()
    const first = await start(booted, 'fail first')
    const second = await start(booted, 'fail second')
    const third = await start(booted, 'fail third')
    for (const child of [first, second, third]) await settled(booted, child.childId)
    const manager = booted.ctx.subagents['manager']!
    const queue = manager.queuePrompt.bind(manager)
    vi.spyOn(manager, 'queuePrompt').mockImplementation((parent, childId, content, source, abort) => {
      if (childId === first.childId) return Promise.reject(new Error('inbox closed'))
      if (childId === second.childId) return rejectWith('queue closed')
      return queue(parent, childId, content, source, abort)
    })

    const report = await resume(booted)

    expect(report.failed).toEqual([
      { id: first.childId, message: 'inbox closed' },
      { id: second.childId, message: 'queue closed' },
    ])
    expect(report.resumed).toEqual([third.childId])
  })

  it('reports children whose session cannot be read and resumes the readable ones', async () => {
    const booted = await boot()
    const first = await start(booted, 'fail first')
    const second = await start(booted, 'fail second')
    const healthy = await start(booted, 'fail third')
    for (const child of [first, second, healthy]) await settled(booted, child.childId)
    const observe = booted.ctx.sessionQuery.observeSession.bind(booted.ctx.sessionQuery)
    // Only the classification read (no projections) fails; catalog reads keep working.
    vi.spyOn(booted.ctx.sessionQuery, 'observeSession').mockImplementation((id, options) => {
      if (options?.projectionMode !== 'none') return observe(id, options)
      if (id === first.childId) return Promise.reject(new Error('unreadable'))
      if (id === second.childId) return rejectWith('corrupt')
      return observe(id, options)
    })

    const report = await resume(booted)

    expect(report.failed).toEqual([
      { id: first.childId, message: 'unreadable' },
      { id: second.childId, message: 'corrupt' },
    ])
    expect(report.resumed).toEqual([healthy.childId])
  })

  it('ignores external and unreadable catalog entries', async () => {
    const booted = await boot()
    const { parent } = booted
    parent.session.append('subagent/catalog', { version: 2, childId: SessionId('external-child'), childCreatedAt: 1, mode: 'external', label: 'external' })
    parent.session.append('subagent/catalog', { version: 1, childId: SessionId('missing-child'), childCreatedAt: 2, mode: 'continuable', label: 'missing' })

    expect(await resume(booted)).toMatchObject({ resumed: [], skipped: [], failed: [] })
  })

  it('leaves a stalled child whose direct parent is not live', async () => {
    const booted = await boot()
    const failed = await start(booted, 'fail now')
    await settled(booted, failed.childId)
    const get = booted.ctx.agents.get.bind(booted.ctx.agents)
    let reads = 0
    // The exact-root check reads the registry once; every later lookup of the root finds it gone.
    vi.spyOn(booted.ctx.agents, 'get').mockImplementation(id => (reads++ === 0 || id !== booted.parent.id ? get(id) : undefined))

    const report = await resume(booted)

    expect(report.resumed).toEqual([])
    expect(report.skipped).toEqual([{ id: failed.childId, reason: 'parent-not-live' }])
  })

  it('refuses a stale root', async () => {
    const booted = await boot()
    const stale = Object.create(booted.parent) as Agent
    await expect(booted.ctx.subagents.resumeStalledChildren(stale, { scope: 'all-stalled' }))
      .rejects.toMatchObject({ code: 'UNAUTHORIZED' })
  })

  it('refuses to run without the session query service', async () => {
    const booted = await boot({ sessionQuery: false })
    await expect(resume(booted)).rejects.toMatchObject({ code: 'SUBAGENT_CONTROL_QUERY_UNAVAILABLE' })
  })

  it('stops after the child in flight when the caller cancels', async () => {
    const booted = await boot()
    const first = await start(booted, 'fail first')
    const second = await start(booted, 'fail second')
    for (const child of [first, second]) await settled(booted, child.childId)
    const abort = new AbortController()
    const manager = booted.ctx.subagents['manager']!
    const queue = manager.queuePrompt.bind(manager)
    vi.spyOn(manager, 'queuePrompt').mockImplementation(async (parent, childId, content, source, cancel) => {
      const id = await queue(parent, childId, content, source, cancel)
      abort.abort()
      return id
    })

    const report = await resume(booted, { scope: 'all-stalled', signal: abort.signal })

    expect(report.resumed).toEqual([first.childId])
    expect(report.skipped).toEqual([])
  })
})

describe('restart recovery', () => {
  /** Stop a host mid-turn: one child hung on a model call, cancelled the way host disposal does. */
  async function stoppedHost(finished = false) {
    const root = mkdtempSync(join(tmpdir(), 'dsh-subagent-restart-'))
    cleanups.push(() => { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); return Promise.resolve() })
    const first = await boot({ root })
    first.adapter.hangOn.add('hang until host stops')
    const child = await start(first, finished ? 'finish quickly' : 'hang until host stops')
    if (!finished) {
      await vi.waitFor(() => { expect(first.adapter.prompts).toHaveLength(1) })
      first.ctx.agents.get(child.childId)!.cancel({ kind: 'disposed' }, { keepInbox: true })
    }
    await settled(first, child.childId)
    await first.ctx.fiber.dispose()
    return { root, childId: child.childId }
  }

  async function reload(root: string, options: { resumeOnRestart?: boolean; sessionQuery?: boolean } = {}) {
    const booted = await boot({ root, parent: false, resumeOnRestart: true, ...options })
    await booted.ctx.agents.resume({ resumeSessionId: SessionId('parent'), agentOptions: { provider: 'mock', model: 'mock' } })
    return booted
  }

  it('revives a child the stopped host left mid-turn when its parent Session is loaded', async () => {
    const { root, childId } = await stoppedHost()
    const booted = await reload(root)
    await vi.waitFor(() => { expect(booted.adapter.prompts).toEqual(['continue']) }, { timeout: 5_000 })
    await vi.waitFor(async () => {
      expect(continues((await loadStoredSession(booted.ctx.sessionPersistence, childId)).events)).toBe(1)
    })
  })

  it('does nothing when restart recovery is disabled', async () => {
    const { root, childId } = await stoppedHost()
    const booted = await reload(root, { resumeOnRestart: false })
    await new Promise(resolve => setTimeout(resolve, 300))
    expect(booted.adapter.prompts).toEqual([])
    expect(continues((await loadStoredSession(booted.ctx.sessionPersistence, childId)).events)).toBe(0)
  })

  it('stays quiet when nothing stalled', async () => {
    const { root } = await stoppedHost(true)
    const booted = await reload(root)
    await new Promise(resolve => setTimeout(resolve, 300))
    expect(booted.adapter.prompts).toEqual([])
  })

  it('reports a deployment that cannot recover without failing the load', async () => {
    const { root } = await stoppedHost()
    const booted = await boot({ root, parent: false, resumeOnRestart: true, sessionQuery: false })
    const warnings: string[] = []
    booted.ctx.logger.warn = (message: string) => { warnings.push(message) }
    await booted.ctx.agents.resume({ resumeSessionId: SessionId('parent'), agentOptions: { provider: 'mock', model: 'mock' } })
    await vi.waitFor(() => { expect(warnings.join(' ')).toContain('restart recovery of "parent" skipped') })
    expect(booted.ctx.agents.get(SessionId('parent'))).toBeDefined()
  })
})

describe('subagents.resumeStalled Remote', () => {
  async function failure(operation: Promise<unknown>): Promise<RemoteError> {
    const error = await operation.then(() => undefined, (thrown: unknown) => thrown)
    expect(error).toBeInstanceOf(RemoteError)
    return error as RemoteError
  }

  it('answers with the resumed, skipped, and failed children and nothing else', async () => {
    const booted = await boot()
    const { ctx, parent, adapter } = booted
    adapter.hangOn.add('hang by user')
    const finished = await start(booted, 'finish quickly')
    const failed = await start(booted, 'fail now')
    const byUser = await start(booted, 'hang by user')
    await vi.waitFor(() => { expect(adapter.prompts).toHaveLength(3) })
    ctx.subagents.interrupt(byUser.childId, { kind: 'user', parentSessionId: parent.id })
    for (const child of [finished, failed, byUser]) await settled(booted, child.childId)

    const receipt = await ctx.subagents.resumeStalled(parent.id)

    expect(Object.keys(receipt).sort()).toEqual(['failed', 'resumed', 'skipped'])
    expect(receipt.resumed).toEqual([failed.childId])
    expect(receipt.failed).toEqual([])
    expect(Object.fromEntries(receipt.skipped.map(entry => [entry.id, entry.reason]))).toEqual({
      [finished.childId]: 'completed',
      [byUser.childId]: 'user-stopped',
    })
  })

  it('is idempotent: a second press starts nothing twice', async () => {
    const booted = await boot()
    const { ctx, parent, adapter } = booted
    const failed = await start(booted, 'fail now')
    await settled(booted, failed.childId)

    const [first, second] = await Promise.all([ctx.subagents.resumeStalled(parent.id), ctx.subagents.resumeStalled(parent.id)])

    expect([...first.resumed, ...second.resumed]).toEqual([failed.childId])
    await vi.waitFor(async () => {
      const events = (await loadStoredSession(ctx.sessionPersistence, failed.childId)).events
      expect(events.at(-1)?.type).toBe('turn/end')
    })
    const third = await ctx.subagents.resumeStalled(parent.id)
    expect(third.resumed).toEqual([])
    expect(adapter.prompts.filter(prompt => prompt === 'continue')).toHaveLength(1)
  })

  it('has nothing to resume for a session without stalled children', async () => {
    const booted = await boot()
    expect(await booted.ctx.subagents.resumeStalled(booted.parent.id)).toEqual({ resumed: [], skipped: [], failed: [] })
  })

  it('rejects an empty id as a bad request', async () => {
    const { ctx } = await boot()
    expect((await failure(ctx.subagents.resumeStalled(SessionId('')))).code).toBe('gateway/bad-request')
  })

  it('refuses a session no live Agent carries', async () => {
    const { ctx } = await boot()
    const error = await failure(ctx.subagents.resumeStalled(SessionId('nobody')))
    expect(error.code).toBe('subagent/parent-unavailable')
    expect(error.details).toEqual({ parentSessionId: 'nobody' })
  })

  it('maps a stale live Agent to unauthorized and anything else to an internal failure', async () => {
    const { ctx, parent } = await boot()
    const resume = vi.spyOn(ctx.subagents, 'resumeStalledChildren')
    resume.mockRejectedValueOnce(new SubagentError('stale', 'UNAUTHORIZED'))
    expect((await failure(ctx.subagents.resumeStalled(parent.id))).code).toBe('subagent/unauthorized')
    resume.mockRejectedValueOnce(new Error('disk gone'))
    const internal = await failure(ctx.subagents.resumeStalled(parent.id))
    expect(internal.code).toBe('gateway/internal')
    expect(internal.message).not.toContain('disk gone')
  })

  it('reports a deployment without the session query as an internal failure', async () => {
    const { ctx, parent } = await boot({ sessionQuery: false })
    expect((await failure(ctx.subagents.resumeStalled(parent.id))).code).toBe('gateway/internal')
  })
})
