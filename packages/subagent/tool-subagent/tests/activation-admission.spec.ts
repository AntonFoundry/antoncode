/** Approved routes apply to direct runtime callers and asynchronous activation setup. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import type { ResolvedSubagentStartRequest, SubagentActivationSpec, SubagentProvider, SubagentRun } from '@deepseek-ai/dsh-subagent'
import SubagentModelSelectionConfig from '../src/model-selection-settings.ts'
import { liveConfig } from '../../../settings/settings/tests/live-config.ts'

const contexts: Context[] = []
afterEach(async () => {
  for (const ctx of contexts.splice(0).reverse()) await ctx.fiber.dispose()
})
const approved = [{ provider: 'alpha', model: 'approved' }]

async function setup(withPolicy = true) {
  const ctx = new Context()
  contexts.push(ctx)
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(SubagentRuntime)
  if (withPolicy) await ctx.plugin(SubagentModelSelectionConfig, { enabled: true, allowedModels: approved })
  const { agent: parent } = await ctx.agents.create({
    sessionId: SessionId('admission-parent'),
    agentOptions: { provider: 'alpha', model: 'approved' },
  })
  const spec: SubagentActivationSpec = {
    provider: 'backend', label: 'admission child', delivery: 'caller',
    signal: new AbortController().signal,
    request: { parent, prompt: [{ type: 'text', text: 'task' }] },
  }
  return { ctx, parent, spec }
}

type ExternalProvider = Omit<SubagentProvider, 'start'> & {
  start: (request: ResolvedSubagentStartRequest) => Promise<SubagentRun>
}

function external(overrides: Partial<ExternalProvider> = {}): ExternalProvider {
  return {
    name: 'backend', inheritsParentContext: false,
    capabilities: { agentOptions: true, agentPreset: false, outputSchema: false, depthLimit: false },
    agentRouteDefaults: { provider: 'alpha', model: 'approved' },
    start: vi.fn(() => Promise.resolve({
      id: SessionId('external-child'), result: Promise.resolve({ output: [], stopReason: 'completed' as const }),
      dispose: () => Promise.resolve(undefined),
    })),
    ...overrides,
  }
}

function opaqueExternal(): ExternalProvider {
  const { agentRouteDefaults: _defaults, ...provider } = external()
  return provider
}

const localCapabilities = { agentOptions: true, agentPreset: false, outputSchema: true, depthLimit: true }

describe('central approved subagent route admission', () => {
  it('rejects direct runtime routes outside policy before local preparation or external start', async () => {
    const { ctx, spec } = await setup()
    const prepareContinuable = vi.fn(() => Promise.resolve({}))
    const removeLocal = ctx.subagents.registerProvider({
      name: 'backend', capabilities: localCapabilities, inheritsParentContext: false, prepareContinuable,
    })
    const denied = { ...spec, request: { ...spec.request, agentOptions: { provider: 'alpha', model: 'denied' } } }
    await expect(ctx.subagents.startActivation(denied)).rejects.toThrow('is not allowed for this Session')
    expect(prepareContinuable).not.toHaveBeenCalled()
    removeLocal()
    const provider = external()
    ctx.subagents.registerProvider(provider)
    await expect(ctx.subagents.startActivation(denied)).rejects.toThrow('is not allowed for this Session')
    expect(provider.start).not.toHaveBeenCalled()
    expect(ctx.agents.list()).toHaveLength(1)
  })

  it('reports rollback failure without masking post-materialization admission denial', async () => {
    const { ctx, parent, spec } = await setup()
    const dispose = vi.fn(() => Promise.reject(new Error('backend release failed')))
    ctx.subagents.registerProvider(external({
      start: () => {
        parent.session.append('subagent/model-selection-policy', { allowedModels: [] })
        return Promise.resolve({
          id: SessionId('rejected-external-child'),
          result: Promise.resolve({ output: [], stopReason: 'completed' as const }),
          dispose,
        })
      },
    }))
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => undefined)
    const starts = vi.fn()
    ctx.on('subagent/start', starts)
    await expect(ctx.subagents.startActivation(spec)).rejects.toThrow('is not allowed for this Session')
    expect(dispose).toHaveBeenCalledOnce()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('admission rollback failed: backend release failed'))
    expect(starts).not.toHaveBeenCalled()
    expect(ctx.agents.list()).toEqual([parent])
  })

  it('uses SDK-style defaults rather than the parent route and rejects opaque external routes', async () => {
    const { ctx, spec } = await setup()
    for (const provider of [
      external({ agentRouteDefaults: { provider: 'beta', model: 'denied' } }),
      opaqueExternal(),
      external({
        capabilities: { agentOptions: false, agentPreset: false, outputSchema: false, depthLimit: false },
      }),
    ]) {
      const remove = ctx.subagents.registerProvider(provider)
      await expect(ctx.subagents.startActivation(spec)).rejects.toThrow(/not allowed|does not expose/)
      expect(provider.start).not.toHaveBeenCalled()
      remove()
    }
    const provider = external()
    ctx.subagents.registerProvider(provider)
    const activation = await ctx.subagents.startActivation(spec)
    await activation.result
    expect(provider.start).toHaveBeenCalledOnce()
    await activation.dispose()
  })

  it('rejects a fork seed whose durable selection overrides the approved creation route', async () => {
    const { ctx, parent, spec } = await setup()
    const seed = Session.create(SessionId('fork-source'))
    seed.append('model/selection', { provider: 'beta', model: 'denied' })
    ctx.subagents.registerProvider({
      name: 'backend', capabilities: localCapabilities, inheritsParentContext: true,
      prepareContinuable: () => Promise.resolve({ seed: seed.snapshotEvents() }),
    })
    const starts = vi.fn()
    ctx.on('subagent/start', starts)
    await expect(ctx.subagents.startActivation(spec)).rejects.toThrow('beta/denied')
    expect(starts).not.toHaveBeenCalled()
    expect(ctx.agents.list()).toEqual([parent])
    expect(parent.session.snapshotEvents().some(event => event.type === 'subagent/catalog')).toBe(false)
  })

  it('revokes a local start while provider preparation awaits, before creating a child', async () => {
    const { ctx, parent, spec } = await setup()
    const entered = Promise.withResolvers<undefined>()
    const proceed = Promise.withResolvers<undefined>()
    ctx.subagents.registerProvider({
      name: 'backend', capabilities: localCapabilities, inheritsParentContext: false,
      prepareContinuable: async () => { entered.resolve(undefined); await proceed.promise; return {} },
    })
    const starting = ctx.subagents.startActivation(spec)
    const rejected = expect(starting).rejects.toThrow('is not allowed for this Session')
    await entered.promise
    parent.session.append('subagent/model-selection-policy', { allowedModels: [] })
    proceed.resolve(undefined)
    await rejected
    expect(ctx.agents.list()).toEqual([parent])
    expect(parent.session.snapshotEvents().some(event => event.type === 'subagent/catalog')).toBe(false)
  })

  it('rechecks after asynchronous Agent publication setup and rolls back without accepting input', async () => {
    const { ctx, parent, spec } = await setup()
    const entered = Promise.withResolvers<undefined>()
    const proceed = Promise.withResolvers<undefined>()
    ctx.subagents.registerProvider({
      name: 'backend', capabilities: localCapabilities, inheritsParentContext: false,
      prepareContinuable: () => Promise.resolve({}),
    })
    const starts = vi.fn()
    ctx.on('subagent/start', starts)
    ctx.on('agent/created', async ({ agent }) => {
      if (agent === parent) return
      entered.resolve(undefined)
      await proceed.promise
    })
    const starting = ctx.subagents.startActivation(spec)
    const rejected = expect(starting).rejects.toThrow('is not allowed for this Session')
    await entered.promise
    parent.session.append('subagent/model-selection-policy', { allowedModels: [] })
    proceed.resolve(undefined)
    await rejected
    expect(starts).not.toHaveBeenCalled()
    expect(ctx.agents.list()).toEqual([parent])
    expect(parent.session.snapshotEvents().some(event => event.type === 'subagent/catalog')).toBe(false)
  })

  it('rechecks external admission after directory setup and refuses a replaced provider', async () => {
    const { ctx, spec } = await setup()
    const entered = Promise.withResolvers<undefined>()
    const proceed = Promise.withResolvers<undefined>()
    const originalEnsure = ctx.workingDirectory.ensure.bind(ctx.workingDirectory)
    vi.spyOn(ctx.workingDirectory, 'ensure').mockImplementation(async (...args) => {
      entered.resolve(undefined)
      await proceed.promise
      return originalEnsure(...args)
    })
    const provider = external()
    const remove = ctx.subagents.registerProvider(provider)
    const starting = ctx.subagents.startActivation(spec)
    const rejected = expect(starting).rejects.toThrow('changed during startup')
    await entered.promise
    remove()
    const replacement = external()
    ctx.subagents.registerProvider(replacement)
    proceed.resolve(undefined)
    await rejected
    expect(provider.start).not.toHaveBeenCalled()
    expect(replacement.start).not.toHaveBeenCalled()
  })

  it('uses the same detached route for admission and external execution across directory setup', async () => {
    const { ctx, spec } = await setup()
    const entered = Promise.withResolvers<undefined>()
    const proceed = Promise.withResolvers<undefined>()
    const originalEnsure = ctx.workingDirectory.ensure.bind(ctx.workingDirectory)
    vi.spyOn(ctx.workingDirectory, 'ensure').mockImplementation(async (...args) => {
      entered.resolve(undefined)
      await proceed.promise
      return originalEnsure(...args)
    })
    const provider = external()
    ctx.subagents.registerProvider(provider)
    const options = { provider: 'alpha', model: 'approved' }
    const starting = ctx.subagents.startActivation({ ...spec, request: { ...spec.request, agentOptions: options } })
    await entered.promise
    options.model = 'denied'
    proceed.resolve(undefined)
    const activation = await starting
    expect(provider.start).toHaveBeenCalledWith(expect.objectContaining({
      agentOptions: { provider: 'alpha', model: 'approved' },
    }))
    await activation.result
    await activation.dispose()
  })

  it('checks a policy owner mounted while a start awaits directory setup', async () => {
    const { ctx, spec } = await setup(false)
    const entered = Promise.withResolvers<undefined>()
    const proceed = Promise.withResolvers<undefined>()
    const originalEnsure = ctx.workingDirectory.ensure.bind(ctx.workingDirectory)
    vi.spyOn(ctx.workingDirectory, 'ensure').mockImplementation(async (...args) => {
      entered.resolve(undefined)
      await proceed.promise
      return originalEnsure(...args)
    })
    const provider = external()
    ctx.subagents.registerProvider(provider)
    const starting = ctx.subagents.startActivation(spec)
    const rejected = expect(starting).rejects.toThrow('is not allowed for this Session')
    await entered.promise
    await ctx.plugin(SubagentModelSelectionConfig, {
      enabled: true, allowedModels: [{ provider: 'beta', model: 'different' }],
    })
    proceed.resolve(undefined)
    await rejected
    expect(provider.start).not.toHaveBeenCalled()
  })

  it.each(['enable', 'tighten'] as const)('denies starts after a failed policy %s write until reconciliation succeeds', async (change) => {
    const { ctx, parent, spec } = await setup(false)
    const settings = await liveConfig(ctx, SubagentModelSelectionConfig)
    if (change === 'tighten') await settings.update({ enabled: true, allowedModels: approved })
    const append = parent.session.append.bind(parent.session)
    const appendSpy = vi.spyOn(parent.session, 'append').mockImplementation((...args) => {
      if (args[0] === 'subagent/model-selection-policy') throw new Error('policy storage failed')
      return append(...args)
    })
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => undefined)
    const provider = external()
    ctx.subagents.registerProvider(provider)
    const desired = change === 'enable' ? approved : [{ provider: 'beta', model: 'replacement' }]
    await settings.update({ enabled: true, allowedModels: desired })
    await expect(ctx.subagents.startActivation(spec)).rejects.toThrow('policy could not be recorded')
    expect(provider.start).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('policy was not recorded'))
    appendSpy.mockRestore()
    ctx.emit('loader/volatile-update', settings.entry)
    if (change === 'enable') {
      const activation = await ctx.subagents.startActivation(spec)
      await activation.result
      await activation.dispose()
    } else {
      await expect(ctx.subagents.startActivation(spec)).rejects.toThrow('is not allowed for this Session')
      expect(provider.start).not.toHaveBeenCalled()
    }
  })

  it('denies new starts after invalid Settings until a valid policy is recorded', async () => {
    const { ctx, spec } = await setup(false)
    const settings = await liveConfig(ctx, SubagentModelSelectionConfig)
    await settings.update({ enabled: true, allowedModels: approved })
    vi.spyOn(ctx.logger, 'warn').mockImplementation(() => undefined)
    const provider = external()
    ctx.subagents.registerProvider(provider)
    await settings.update({ enabled: true, allowedModels: [] })
    await expect(ctx.subagents.startActivation(spec)).rejects.toThrow('policy could not be recorded')
    expect(provider.start).not.toHaveBeenCalled()
    await settings.update({ enabled: true, allowedModels: approved })
    const activation = await ctx.subagents.startActivation(spec)
    await activation.result
    await activation.dispose()
  })

  it('leaves opaque external execution available without an active policy', async () => {
    const { ctx, parent, spec } = await setup()
    parent.session.append('subagent/model-selection-policy', { allowedModels: [] })
    const provider = opaqueExternal()
    ctx.subagents.registerProvider(provider)
    const activation = await ctx.subagents.startActivation(spec)
    await activation.result
    expect(provider.start).toHaveBeenCalledOnce()
    await activation.dispose()
  })

  it('rejects a pending start when its guard owner unloads during directory setup', async () => {
    const { ctx, spec } = await setup()
    const entered = Promise.withResolvers<undefined>()
    const proceed = Promise.withResolvers<undefined>()
    const originalEnsure = ctx.workingDirectory.ensure.bind(ctx.workingDirectory)
    vi.spyOn(ctx.workingDirectory, 'ensure').mockImplementation(async (...args) => {
      entered.resolve(undefined)
      await proceed.promise
      return originalEnsure(...args)
    })
    const provider = external()
    ctx.subagents.registerProvider(provider)
    const fiber = await ctx.plugin((owner) => {
      ctx.subagents.registerActivationGuard(owner, () => () => {})
    })
    const starting = ctx.subagents.startActivation(spec)
    const rejected = expect(starting).rejects.toThrow()
    await entered.promise
    await fiber.dispose()
    proceed.resolve(undefined)
    await rejected
    expect(provider.start).not.toHaveBeenCalled()
  })

  it('owns guard registration on its plugin fiber and removes it on unload', async () => {
    const { ctx, spec } = await setup()
    const provider = external()
    ctx.subagents.registerProvider(provider)
    const guard = vi.fn(() => () => { throw new Error('owner denial') })
    const fiber = await ctx.plugin((owner) => { ctx.subagents.registerActivationGuard(owner, guard) })
    await expect(ctx.subagents.startActivation(spec)).rejects.toThrow('owner denial')
    await fiber.dispose()
    const activation = await ctx.subagents.startActivation(spec)
    await activation.result
    expect(guard).toHaveBeenCalledOnce()
    await activation.dispose()
  })
})
