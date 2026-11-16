import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { AgentRouteDeniedError } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { Session, SessionId, SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import { liveConfig } from '../../../settings/settings/tests/live-config.ts'
import SubagentModelSelectionConfig from '../src/model-selection-settings.ts'

const contexts: Context[] = []
const allowed = [{ provider: 'alpha', model: 'first' }, { provider: 'beta', model: 'second' }]

afterEach(async () => {
  for (const ctx of contexts.splice(0).reverse()) await ctx.fiber.dispose()
})

async function setup(enabled = true, beforeMount?: (ctx: Context) => void) {
  const ctx = new Context()
  contexts.push(ctx)
  beforeMount?.(ctx)
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(SubagentRuntime)
  const settings = await liveConfig(ctx, SubagentModelSelectionConfig, { enabled, allowedModels: allowed })
  const handle = await ctx.agents.create({ sessionId: SessionId('capture-parent'), agentOptions: { provider: 'alpha', model: 'first' } })
  return { ctx, settings, agent: handle.agent, handle }
}

describe('Settings operation-local approved routes', () => {
  it('captures detached immutable routes and denies unapproved candidates', async () => {
    const { ctx, agent } = await setup()
    const capture = ctx.subagentModelSelection.captureApprovedRoutes(agent)
    expect(capture.routes).toEqual(allowed)
    expect(Object.isFrozen(capture.routes)).toBe(true)
    expect(Object.isFrozen(capture.routes[0])).toBe(true)
    expect(() => { capture.check(allowed[0]!) }).not.toThrow()
    expect(() => { capture.check({ provider: 'alpha', model: 'unknown' }) }).toThrow(AgentRouteDeniedError)
  })

  it('fails on disabled authorization and rejects a stale or removed owner', async () => {
    const { ctx, agent, settings } = await setup(false)
    expect(() => { ctx.subagentModelSelection.captureApprovedRoutes(agent) }).toThrow('disabled')
    await settings.update({ enabled: true })
    const capture = ctx.subagentModelSelection.captureApprovedRoutes(agent)
    await settings.fiber.dispose()
    expect(() => { capture.check(allowed[0]!) }).toThrow()
    await liveConfig(ctx, SubagentModelSelectionConfig, { enabled: true, allowedModels: allowed })
    expect(() => { capture.check(allowed[0]!) }).toThrow()
    expect(() => { ctx.subagentModelSelection.captureApprovedRoutes(agent).check(allowed[0]!) }).not.toThrow()
  })

  it('rejects while its Settings owner is unloading', async () => {
    const { ctx, agent, settings } = await setup()
    const capture = ctx.subagentModelSelection.captureApprovedRoutes(agent)
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    settings.fiber.ctx.effect(() => async () => { entered.resolve(undefined); await release.promise })
    const disposal = settings.fiber.dispose()
    try {
      await entered.promise
      expect(() => { capture.check(allowed[0]!) }).toThrow()
    } finally { release.resolve(undefined); await disposal }
  })

  it('rejects when an ancestor begins unloading before the Settings fiber', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
    await ctx.plugin(AgentLoop, { agents: [] })
    await ctx.plugin(SubagentRuntime)
    const entered = Promise.withResolvers<undefined>()
    const resume = Promise.withResolvers<undefined>()
    const ancestor = await ctx.plugin({ name: 'settings-ancestor', async apply(owner: Context) {
      await owner.plugin(SubagentModelSelectionConfig, { enabled: true, allowedModels: allowed })
      owner.effect(() => async () => { entered.resolve(undefined); await resume.promise })
    } })
    const agent = await ctx.agentLoop.create(SessionId('ancestor-child'), { provider: 'alpha', model: 'first' })
    const capture = ctx.subagentModelSelection.captureApprovedRoutes(agent)
    const disposal = ancestor.dispose()
    try {
      await entered.promise
      expect(() => { capture.check(allowed[0]!) }).toThrow()
    } finally { resume.resolve(undefined); await disposal }
  })

  it.each(['enabled', 'allowedModels'] as const)('invalidates %s ABA even when an earlier Loader listener throws', async (field) => {
    const { ctx, agent, settings } = await setup()
    const capture = ctx.subagentModelSelection.captureApprovedRoutes(agent)
    let notifications = 0
    const off = ctx.on('loader/volatile-update', () => {
      notifications++
      throw new Error('earlier listener failed')
    }, { global: true, prepend: true })
    try {
      if (field === 'enabled') {
        await settings.update({ enabled: false })
        await settings.update({ enabled: true })
      } else {
        await settings.update({ allowedModels: [allowed[0]!] })
        await settings.update({ allowedModels: allowed })
      }
      expect(notifications).toBe(2)
      expect(() => { capture.check(allowed[0]!) }).toThrow('changed during operation')
    } finally { off() }
    expect(() => { ctx.subagentModelSelection.captureApprovedRoutes(agent).check(allowed[0]!) }).not.toThrow()
  })

  it('rejects colliding-delimiter routes when recorded policy differs from Settings', async () => {
    const { ctx, agent, settings } = await setup()
    const first = { provider: 'alpha\0beta', model: 'gamma' }
    const second = { provider: 'alpha', model: 'beta\0gamma' }
    await settings.update({ allowedModels: [first] })
    agent.session.append('subagent/model-selection-policy', { allowedModels: [second] })
    expect(() => { ctx.subagentModelSelection.captureApprovedRoutes(agent) }).toThrow('not reconciled')
  })

  it('reconciles exact routes even when their delimiter representations collide', async () => {
    const { ctx, agent, settings } = await setup()
    const first = { provider: 'alpha\0beta', model: 'gamma' }
    const second = { provider: 'alpha', model: 'beta\0gamma' }
    await settings.update({ allowedModels: [first] })
    const capture = ctx.subagentModelSelection.captureApprovedRoutes(agent)
    await settings.update({ allowedModels: [second] })
    expect(() => { capture.check(first) }).toThrow('changed during operation')
    const current = ctx.subagentModelSelection.captureApprovedRoutes(agent)
    expect(current.routes).toEqual([second])
    expect(() => { current.check(first) }).toThrow(AgentRouteDeniedError)
    expect(() => { current.check(second) }).not.toThrow()
  })

  it('invalidates a capture after settings revoke and re-enable with identical routes', async () => {
    const { ctx, agent, settings } = await setup()
    const capture = ctx.subagentModelSelection.captureApprovedRoutes(agent)
    await settings.update({ enabled: false })
    await settings.update({ enabled: true })
    expect(() => { capture.check(allowed[0]!) }).toThrow('changed during operation')
    expect(() => { ctx.subagentModelSelection.captureApprovedRoutes(agent).check(allowed[0]!) }).not.toThrow()
  })

  it('invalidates a capture on same-session policy ABA but not another session event', async () => {
    const { ctx, agent } = await setup()
    const capture = ctx.subagentModelSelection.captureApprovedRoutes(agent)
    const other = await ctx.agentLoop.create(SessionId('capture-other'), { provider: 'alpha', model: 'first' })
    other.session.append('subagent/model-selection-policy', { allowedModels: [] })
    expect(() => { capture.check(allowed[0]!) }).not.toThrow()
    agent.session.append('subagent/model-selection-policy', { allowedModels: [] })
    agent.session.append('subagent/model-selection-policy', { allowedModels: allowed })
    expect(() => { capture.check(allowed[0]!) }).toThrow('changed during operation')
  })

  it('rejects a just-committed identical policy inside an earlier event observer', async () => {
    const slot: { check?: () => void } = {}
    let failure: unknown
    const { ctx, agent } = await setup(true, (early) => {
      early.on('session/event', (session, event) => {
        if (session.id !== SessionId('capture-parent') || event.type !== 'subagent/model-selection-policy' || slot.check === undefined) return
        try { slot.check() } catch (error: unknown) { failure = error }
      })
    })
    const capture = ctx.subagentModelSelection.captureApprovedRoutes(agent)
    slot.check = () => { capture.check(allowed[0]!) }
    agent.session.append('subagent/model-selection-policy', { allowedModels: allowed })
    expect(failure).toBeInstanceOf(Error)
    expect(String(failure)).toContain('changed during operation')
  })

  it('rejects a checkpointed policy revision at or beyond the current Session end', async () => {
    const { ctx } = await setup()
    const id = SessionId('corrupt-revision')
    const source = Session.create(id)
    source.append('subagent/model-selection-policy', { allowedModels: allowed })
    const events = source.snapshotEvents()
    const prepared = Session.create(id, events, source.header)
    ctx.sessionProjections.hydrate(prepared, {
      subagentApprovedRouteRevision: { ver: 1, seq: SessionSeq(0), val: prepared.seq },
    }, events, SessionLogOffset(0))
    const agent = { id, session: prepared } as Agent
    const leave = ctx.agents.enter(agent, undefined)
    try {
      expect(() => { ctx.subagentModelSelection.captureApprovedRoutes(agent) }).toThrow('revision is invalid')
    } finally { leave() }
  })

  it('does not invalidate a capture on unrelated events in the same Session', async () => {
    const { ctx, agent } = await setup()
    const capture = ctx.subagentModelSelection.captureApprovedRoutes(agent)
    agent.session.append('model/selection', { provider: 'alpha', model: 'first' })
    expect(() => { capture.check(allowed[0]!) }).not.toThrow()
  })

  it('rejects same-object Agent re-registration', async () => {
    const { ctx, agent, handle } = await setup()
    const capture = ctx.subagentModelSelection.captureApprovedRoutes(agent)
    await handle.dispose()
    const detach = ctx.agents.enter(agent, undefined)
    try { expect(() => { capture.check(allowed[0]!) }).toThrow() } finally { detach() }
  })
})
