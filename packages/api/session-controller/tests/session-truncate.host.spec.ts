/** Session Controller tail truncation over a real Agent loop and JSONL persistence. */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { remoteErrorOf } from '@deepseek-ai/dsh-typert-protocol'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { createSessionTestController } from './test-remote.ts'

const contexts: Context[] = []
const roots: string[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  try {
    await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose()))
  } finally {
    await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
  }
})

const message = (text: string) => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })

function userTexts(events: readonly SessionEvent[]): string[] {
  return events.flatMap(event => event.type === 'user/message'
    ? event.data.content.flatMap(part => part.type === 'text' ? [part.text] : [])
    : [])
}

async function harness() {
  const root = await mkdtemp(join(tmpdir(), 'dsh-session-truncate-'))
  roots.push(root)
  const ctx = new Context()
  contexts.push(ctx)
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(JsonlSessionPersistence, { root: join(root, 'logs'), compression: 'none' })
  const loop = await mountAgentLoopTestHarness(ctx)
  const adapter = new MockAdapter(Array.from({ length: 8 }, (_, index) => textResponse(`reply ${String(index + 1)}`)))
  ctx.llm.registerAdapter(['mock'], adapter)
  ctx.provide('workspaceRegistry', { list: () => [], archivedSessionIds: [] } as never)
  const controller = await createSessionTestController(ctx, {
    defaultModelSelection: () => ({ provider: 'mock', model: 'mock' }),
    cwd: root,
  })
  const created = await controller.create({ cwd: root })
  const agent = ctx.agents.get(created.sessionId)!
  await agent.model.select({ provider: 'mock', model: 'mock' })
  for (const text of ['A', 'B']) {
    agent.followup(message(text))
    await agent.whenIdle()
  }
  await ctx.sessions.flush(agent.session)
  return { ctx, root, loop, adapter, controller, agent, sessionId: created.sessionId }
}

function seqOfUser(agent: Agent, text: string): number {
  // oxlint-disable-next-line typescript/no-deprecated -- the test reads the complete live log.
  const event = agent.session.snapshotEvents().find(entry => entry.type === 'user/message' && userTexts([entry])[0] === text)
  return event!.seq
}

async function refusal(promise: Promise<unknown>): Promise<unknown> {
  const error = await promise.then(() => undefined, (rejected: unknown) => rejected)
  const remote = remoteErrorOf(error)
  return remote === undefined ? error : { code: remote.code, details: remote.details }
}

describe('session.truncate', () => {
  it('cuts the message and its tail durably and resumes with a model history that excludes it', async () => {
    const { ctx, adapter, controller, agent, sessionId } = await harness()
    const fromSeq = seqOfUser(agent, 'B')
    const truncated = vi.fn()
    ctx.on('api-session/truncated', truncated)
    const removed = vi.fn()
    ctx.on('api-session/removed', removed)

    // oxlint-disable-next-line typescript/no-deprecated -- the test reads the complete live log.
    const firstTurnEnd = agent.session.snapshotEvents().find(event => event.type === 'turn/end')!.seq

    const result = await controller.truncate({ sessionId, fromSeq })

    // The turn opened by the removed message goes with it, including its delivery scaffolding.
    expect(result).toEqual({ length: firstTurnEnd + 1 })
    expect(truncated).toHaveBeenCalledExactlyOnceWith(sessionId, firstTurnEnd + 1)
    expect(removed).not.toHaveBeenCalled()
    const resumed = ctx.agents.get(sessionId)!
    expect(resumed).not.toBe(agent)
    // oxlint-disable-next-line typescript/no-deprecated -- the test reads the complete live log.
    const live = resumed.session.snapshotEvents()
    expect(live.map(event => event.seq)).toEqual(live.map((_, index) => index))
    expect(userTexts(live)).toEqual(['A'])
    // Resume appends its own non-model `session/end-seed` boundary after the kept prefix.
    expect(live.slice(-2).map(event => event.type)).toEqual(['turn/end', 'session/end-seed'])

    await using reader = await ctx.sessionPersistence.open(sessionId, 'read')
    expect((await reader.read()).events).toEqual(live)

    await resumed.model.select({ provider: 'mock', model: 'mock' })
    resumed.followup(message('C'))
    await resumed.whenIdle()
    const request = JSON.stringify(adapter.requests.at(-1)?.messages)
    expect(request).toContain('"A"')
    expect(request).toContain('reply 1')
    expect(request).toContain('"C"')
    expect(request).not.toContain('"B"')
    expect(request).not.toContain('reply 2')
  })

  it('drops input that was queued in the kept prefix and delivered in the removed tail', async () => {
    const { ctx, controller, agent, sessionId } = await harness()
    agent.followup(message('C'))
    agent.inbox.append('next-turn', message('D'))
    await agent.whenIdle()
    await ctx.sessions.flush(agent.session)
    // oxlint-disable-next-line typescript/no-deprecated -- the test reads the complete live log.
    expect(userTexts(agent.session.snapshotEvents())).toEqual(['A', 'B', 'C', 'D'])

    await controller.truncate({ sessionId, fromSeq: seqOfUser(agent, 'D') })

    const resumed = ctx.agents.get(sessionId)!
    await resumed.whenIdle()
    expect(resumed.inbox.nextTurn).toEqual([])
    // oxlint-disable-next-line typescript/no-deprecated -- the test reads the complete live log.
    const live = resumed.session.snapshotEvents()
    expect(userTexts(live)).toEqual(['A', 'B', 'C'])
    expect(live.at(-2)).toMatchObject({ type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } })
    expect(live.map(event => event.seq)).toEqual(live.map((_, index) => index))
  })

  it.each([
    { name: 'seq 0', fromSeq: () => 0 },
    { name: 'a seq past the log end', fromSeq: (agent: Agent) => agent.session.seq + 5 },
  ])('refuses $name without touching the log', async ({ fromSeq }) => {
    const { controller, agent, sessionId, ctx } = await harness()
    // oxlint-disable-next-line typescript/no-deprecated -- the test reads the complete live log.
    const before = agent.session.snapshotEvents()
    expect(await refusal(controller.truncate({ sessionId, fromSeq: fromSeq(agent) }))).toEqual({
      code: 'session/truncate-unavailable', details: { sessionId, reason: 'invalid-seq' },
    })
    expect(ctx.agents.get(sessionId)).toBe(agent)
    // oxlint-disable-next-line typescript/no-deprecated -- the test reads the complete live log.
    expect(agent.session.snapshotEvents()).toEqual(before)
  })

  it('rejects a non-integer seq as a bad request', async () => {
    const { controller, sessionId } = await harness()
    expect(await refusal(controller.truncate({ sessionId, fromSeq: 1.5 }))).toMatchObject({ code: 'gateway/bad-request' })
  })

  it('refuses while the Agent is running', async () => {
    const { controller, agent, sessionId } = await harness()
    vi.spyOn(agent, 'status', 'get').mockReturnValue('running')
    expect(await refusal(controller.truncate({ sessionId, fromSeq: seqOfUser(agent, 'B') }))).toEqual({
      code: 'session/truncate-unavailable', details: { sessionId, reason: 'running' },
    })
  })

  it('refuses while a subagent it started is running', async () => {
    const { ctx, controller, agent, sessionId } = await harness()
    const child = { id: 'child' as SessionId, status: 'running' } as Agent
    vi.spyOn(ctx.agents, 'list').mockReturnValue([agent, child])
    vi.spyOn(ctx.agents, 'isOwnedBy').mockImplementation((id, owner) => id === child.id && owner === agent)
    expect(await refusal(controller.truncate({ sessionId, fromSeq: seqOfUser(agent, 'B') }))).toEqual({
      code: 'session/truncate-unavailable', details: { sessionId, reason: 'subagent-running' },
    })
  })

  it('refuses a cut whose removed tail created a subagent child, and resumes the Session unchanged', async () => {
    const { ctx, controller, agent, sessionId } = await harness()
    agent.session.append('subagent/catalog', {
      version: 1, childId: 'child-session' as SessionId, childCreatedAt: 1, mode: 'one-shot',
    })
    await ctx.sessions.flush(agent.session)
    // oxlint-disable-next-line typescript/no-deprecated -- the test reads the complete live log.
    const before = agent.session.snapshotEvents()
    expect(await refusal(controller.truncate({ sessionId, fromSeq: seqOfUser(agent, 'B') }))).toEqual({
      code: 'session/truncate-unavailable', details: { sessionId, reason: 'subagent-child' },
    })
    // oxlint-disable-next-line typescript/no-deprecated -- the test reads the complete live log.
    expect(ctx.agents.get(sessionId)?.session.snapshotEvents()).toEqual(before)
  })

  it('refuses a cut inside a fork-inherited prefix', async () => {
    const { ctx, controller, agent, sessionId } = await harness()
    const fork = await controller.fork({ sessionId })
    const child = ctx.agents.get(fork.sessionId)!
    expect(await refusal(controller.truncate({ sessionId: child.id, fromSeq: seqOfUser(agent, 'B') }))).toEqual({
      code: 'session/truncate-unavailable', details: { sessionId: child.id, reason: 'inherited' },
    })
  })

  it('refuses a live Agent that another owner published', async () => {
    const { ctx, loop, controller } = await harness()
    const foreign = await loop.create('foreign-session' as SessionId, { provider: 'mock', model: 'mock' }, { cwd: '/tmp' })
    foreign.followup(message('A'))
    await foreign.whenIdle()
    await ctx.sessions.flush(foreign.session)
    expect(await refusal(controller.truncate({ sessionId: foreign.id, fromSeq: 1 }))).toEqual({
      code: 'session/truncate-unavailable', details: { sessionId: foreign.id, reason: 'not-reloadable' },
    })
  })
})
