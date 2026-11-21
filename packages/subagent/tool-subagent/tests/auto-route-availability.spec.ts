import { describe, expect, it, vi } from 'vitest'
import { createVolatile, updateVolatile } from '@deepseek-ai/cosmokit'
import type { Agent } from '@deepseek-ai/dsh-agent'
import ModelIntelService from '@deepseek-ai/dsh-model-intel'
import { LlmError, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { SubagentStartRequest } from '@deepseek-ai/dsh-subagent'
import { MockAdapter } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { MemoryCredentials } from './memory-credentials.ts'
import {
  callSubagent, modelSelectionSetupAgent, modelSelectionSetupSettings, setup, text,
} from './harness.ts'

const routes = [
  { provider: 'openai', model: 'unavailable' },
  { provider: 'openai', model: 'available' },
]

async function setupAutomatic(
  onStart?: (request: SubagentStartRequest) => Promise<void> | void,
  childReasoningEffort?: string,
) {
  const starts: SubagentStartRequest[] = []
  const ctx = await setup({
    provider: 'mock',
    withModelSelection: true,
    childModel: createVolatile('auto'),
    parentAgentOptions: { provider: 'openai', model: 'parent' },
    ...childReasoningEffort === undefined ? {} : {
      childReasoningEffort: createVolatile<string | undefined>(childReasoningEffort),
    },
  }, { onStart: (request) => { starts.push(request); return onStart?.(request) } })
  const parent = modelSelectionSetupAgent(ctx)
  const settings = modelSelectionSetupSettings(ctx)
  await settings.update({ allowedModels: routes })
  await ctx.plugin(MemoryCredentials, { OPENAI_API_KEY: 'test-key' })
  await ctx.plugin(ModelIntelService, {
    enabled: true,
    researchIntervalHours: 168,
    checkIntervalMinutes: 30,
    researchRoute: '',
  })
  ctx.get('model-intel')!.injectDatasheet({ fetchedAt: '2026-01-02T00:00:00Z', entries: [
    { ...routes[0]!, coding: 90 }, { ...routes[1]!, coding: 70 },
  ] })
  return { ctx, parent, starts }
}

function registerAvailabilityAdapter(ctx: Awaited<ReturnType<typeof setupAutomatic>>['ctx']) {
  const adapter = new MockAdapter([], {
    efforts: [{ id: ReasoningEffortId('high'), name: 'High' }],
    defaultEffort: ReasoningEffortId('high'),
  })
  const resolve = adapter.resolveModel.bind(adapter)
  const lookup = vi.spyOn(adapter, 'resolveModel').mockImplementation((provider, model) => model === 'unavailable'
    ? Promise.reject(new LlmError('model is unavailable', 'MODEL_UNAVAILABLE'))
    : resolve(provider, model))
  const registration = ctx.llm.registerAdapter(['openai'], adapter)
  return { lookup, registration }
}

describe('automatic route availability', () => {
  it('falls through unavailable metadata and starts the next ranked approved route', async () => {
    const { ctx, parent, starts } = await setupAutomatic()
    const { lookup } = registerAvailabilityAdapter(ctx)
    expect(() => { ctx.subagentModelSelection.captureApprovedRoutes(parent) }).not.toThrow()

    const result = await callSubagent(ctx, { description: 'auto', prompt: 'implement code' })

    expect(result.isError, text(result)).toBe(false)
    expect(lookup.mock.calls.slice(0, 2).map(([, model]) => model)).toEqual(['unavailable', 'available'])
    expect(starts).toHaveLength(1)
    expect(starts[0]?.agentOptions).toEqual({ provider: 'openai', model: 'available' })
  })

  it('does not fall through a non-availability metadata failure', async () => {
    const { ctx, starts } = await setupAutomatic()
    const adapter = new MockAdapter([])
    const lookup = vi.spyOn(adapter, 'resolveModel').mockRejectedValue(new LlmError('invalid metadata', 'INVALID_MODEL'))
    ctx.llm.registerAdapter(['openai'], adapter)

    const result = await callSubagent(ctx, { description: 'auto', prompt: 'implement code' })

    expect(result.isError).toBe(true)
    expect(text(result)).toContain('invalid metadata')
    expect(lookup).toHaveBeenCalledOnce()
    expect(starts).toEqual([])
  })

  it('preserves the first automatic route when a configured effort override is present', async () => {
    const { ctx, starts } = await setupAutomatic(undefined, 'high')
    const { lookup } = registerAvailabilityAdapter(ctx)

    const result = await callSubagent(ctx, { description: 'auto', prompt: 'implement code' })

    expect(result.isError).toBe(true)
    expect(text(result)).toContain('model is unavailable')
    expect(lookup.mock.calls.map(([, model]) => model)).toEqual(['unavailable'])
    expect(starts).toEqual([])
  })

  it('preserves the first automatic route when an explicit effort override is present', async () => {
    const { ctx, starts } = await setupAutomatic()
    const { lookup } = registerAvailabilityAdapter(ctx)

    const result = await callSubagent(ctx, {
      description: 'auto', prompt: 'implement code', reasoning_effort: 'high',
    })

    expect(result.isError).toBe(true)
    expect(text(result)).toContain('model is unavailable')
    expect(lookup.mock.calls.map(([, model]) => model)).toEqual(['unavailable'])
    expect(starts).toEqual([])
  })

  it('does not fall through an explicit route override', async () => {
    const { ctx, starts } = await setupAutomatic()
    const { lookup } = registerAvailabilityAdapter(ctx)

    const result = await callSubagent(ctx, {
      description: 'auto', prompt: 'implement code', provider: 'openai', model: 'unavailable',
    })

    expect(result.isError).toBe(true)
    expect(text(result)).toContain('model is unavailable')
    expect(lookup.mock.calls.map(([, model]) => model)).toEqual(['unavailable'])
    expect(starts).toEqual([])
  })

  it('keeps prior automatic selection behavior when Settings are disabled', async () => {
    const starts: SubagentStartRequest[] = []
    const ctx = await setup({
      provider: 'mock', withModelSelection: true, hostSelectionEnabled: false,
      childModel: createVolatile('auto'), parentAgentOptions: { provider: 'openai', model: 'parent' },
    }, { onStart: (request) => { starts.push(request) } })
    await ctx.plugin(MemoryCredentials, { OPENAI_API_KEY: 'test-key' })
    await ctx.plugin(ModelIntelService, {
      enabled: true, researchIntervalHours: 168, checkIntervalMinutes: 30, researchRoute: '',
    })
    ctx.get('model-intel')!.injectDatasheet({ fetchedAt: '2026-01-02T00:00:00Z', entries: [
      { provider: 'openai', model: 'unavailable', coding: 90 },
    ] })
    registerAvailabilityAdapter(ctx)

    const result = await callSubagent(ctx, { description: 'auto', prompt: 'implement code' })

    expect(result.isError).toBe(false)
    expect(starts[0]?.agentOptions).toBeUndefined()
  })

  it('freezes live route defaults while automatic metadata is pending', async () => {
    const sessionDefaults = createVolatile<Record<string, string>>({})
    const effort = createVolatile<string | undefined>(undefined)
    const starts: SubagentStartRequest[] = []
    const ctx = await setup({
      provider: 'mock', withModelSelection: true, childModel: createVolatile('auto'),
      childModelBySession: sessionDefaults, childReasoningEffort: effort,
      parentAgentOptions: { provider: 'openai', model: 'parent' },
    }, { onStart: (request) => { starts.push(request) } })
    const settings = modelSelectionSetupSettings(ctx)
    await settings.update({ allowedModels: routes })
    await ctx.plugin(MemoryCredentials, { OPENAI_API_KEY: 'test-key' })
    await ctx.plugin(ModelIntelService, {
      enabled: true, researchIntervalHours: 168, checkIntervalMinutes: 30, researchRoute: '',
    })
    ctx.get('model-intel')!.injectDatasheet({ fetchedAt: '2026-01-02T00:00:00Z', entries: [
      { ...routes[1]!, coding: 70 },
    ] })
    const adapter = new MockAdapter([], {
      efforts: [{ id: ReasoningEffortId('high'), name: 'High' }], defaultEffort: ReasoningEffortId('high'),
    })
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const resolve = adapter.resolveModel.bind(adapter)
    vi.spyOn(adapter, 'resolveModel').mockImplementation(async (...args) => {
      entered.resolve(undefined)
      await release.promise
      return resolve(...args)
    })
    ctx.llm.registerAdapter(['openai'], adapter)
    const pending = callSubagent(ctx, { description: 'auto', prompt: 'implement code' })
    await entered.promise
    updateVolatile(sessionDefaults, createVolatile({ [modelSelectionSetupAgent(ctx).id]: 'openai/unavailable' }))
    updateVolatile(effort, createVolatile<string | undefined>('high'))
    release.resolve(undefined)

    const result = await pending
    expect(result.isError, text(result)).toBe(false)
    expect(starts[0]?.agentOptions).toEqual({ provider: 'openai', model: 'available' })
  })

  it('uses ordinary preflight and validates the inherited route when ranking is empty', async () => {
    const { ctx, parent } = await setupAutomatic()
    const adapter = new MockAdapter([])
    const lookup = vi.spyOn(adapter, 'resolveModel')
    ctx.llm.registerAdapter(['openai'], adapter)
    await modelSelectionSetupSettings(ctx).update({ allowedModels: [...routes, { provider: 'openai', model: 'parent' }] })
    ctx.get('model-intel')!.injectDatasheet({ fetchedAt: '2026-01-02T00:00:00Z', entries: [] })
    let returned = false
    vi.spyOn(ctx.subagents, 'startActivation').mockImplementation(async (_spec, admission) => {
      const child = { model: { current: () => ({ provider: 'openai', model: 'parent' }) } } as Agent
      admission?.(child)
      returned = true
      return { childId: SessionId('empty-ranking-child'), result: Promise.resolve({ output: [], stopReason: 'completed' }), async dispose() {} }
    })

    const result = await callSubagent(ctx, { description: 'auto', prompt: 'implement code' })

    expect(result.isError, text(result)).toBe(false)
    expect(lookup.mock.calls.some(([, model]) => model === 'parent')).toBe(true)
    expect(returned).toBe(true)
    expect(parent).toBeDefined()
  })

  it('rejects a materialized local child on a different approved route', async () => {
    const { ctx } = await setupAutomatic()
    registerAvailabilityAdapter(ctx)
    let returned = false
    vi.spyOn(ctx.subagents, 'startActivation').mockImplementation(async (_spec, admission) => {
      const child = { model: { current: () => routes[0] } } as Agent
      admission?.(child)
      returned = true
      return {
        childId: child.id,
        result: Promise.resolve({ output: [], stopReason: 'completed' }),
        async dispose() {},
      }
    })

    const result = await callSubagent(ctx, { description: 'auto', prompt: 'implement code' })

    expect(result.isError).toBe(true)
    expect(text(result)).toContain('materialized child LLM route changed')
    expect(returned).toBe(false)
  })

  it('rejects when inherited parent effort changes during metadata lookup', async () => {
    const { ctx, parent, starts } = await setupAutomatic()
    const adapter = new MockAdapter([], {
      efforts: [{ id: ReasoningEffortId('high'), name: 'High' }], defaultEffort: ReasoningEffortId('high'),
    })
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const resolve = adapter.resolveModel.bind(adapter)
    vi.spyOn(adapter, 'resolveModel').mockImplementation(async (...args) => {
      entered.resolve(undefined)
      await release.promise
      return resolve(...args)
    })
    ctx.llm.registerAdapter(['openai'], adapter)
    const pending = callSubagent(ctx, { description: 'auto', prompt: 'implement code' })
    await entered.promise
    parent.session.append('request/header', {
      reason: 'initial', header: {
        config: { provider: 'openai', model: 'parent', reasoningEffort: ReasoningEffortId('high') },
      },
    })
    release.resolve(undefined)

    const result = await pending
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('parent child-route inheritance changed')
    expect(starts).toEqual([])
  })

  it('rejects when real Settings change after ranking before activation', async () => {
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const { ctx, starts } = await setupAutomatic(async () => { entered.resolve(undefined); await release.promise })
    registerAvailabilityAdapter(ctx)
    const settings = modelSelectionSetupSettings(ctx)
    const pending = callSubagent(ctx, { description: 'auto', prompt: 'implement code' })
    await entered.promise
    await settings.update({ allowedModels: [routes[1]!] })
    release.resolve(undefined)

    const result = await pending
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('authorization')
    expect(starts).toHaveLength(1)
  })

  it('rechecks skipped adapter ownership before probing a later candidate', async () => {
    const { ctx, starts } = await setupAutomatic()
    const adapter = new MockAdapter([])
    const original = adapter.resolveModel.bind(adapter)
    const lookup = vi.spyOn(adapter, 'resolveModel').mockImplementation(async (...args) => {
      if (args[1] === 'unavailable') {
        registration.replace([])
        throw new LlmError('model unavailable', 'MODEL_UNAVAILABLE')
      }
      return original(...args)
    })
    const registration = ctx.llm.registerAdapter(['openai'], adapter)

    const result = await callSubagent(ctx, { description: 'auto', prompt: 'implement code' })

    expect(result.isError).toBe(true)
    expect(text(result)).toContain('adapter')
    expect(lookup).toHaveBeenCalledOnce()
    expect(starts).toEqual([])
  })

  it('rejects tool owner disposal before a later candidate probe', async () => {
    const { ctx, starts } = await setupAutomatic()
    const adapter = new MockAdapter([])
    const original = adapter.resolveModel.bind(adapter)
    let calls = 0
    const lookup = vi.spyOn(adapter, 'resolveModel').mockImplementation(async (...args) => {
      calls++
      if (calls === 1) {
        await modelSelectionSetupAgent(ctx).ctx.fiber.dispose()
        throw new LlmError('model unavailable', 'MODEL_UNAVAILABLE')
      }
      return original(...args)
    })
    ctx.llm.registerAdapter(['openai'], adapter)

    const result = await callSubagent(ctx, { description: 'auto', prompt: 'implement code' })

    expect(result.isError).toBe(true)
    expect(lookup).toHaveBeenCalledOnce()
    expect(starts).toEqual([])
  })

  it('rejects adapter replacement after an earlier unavailable candidate informed selection', async () => {
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const { ctx } = await setupAutomatic(async () => { entered.resolve(undefined); await release.promise })
    const { registration } = registerAvailabilityAdapter(ctx)
    const pending = callSubagent(ctx, { description: 'auto', prompt: 'implement code' })
    await entered.promise
    registration.replace([])
    release.resolve(undefined)

    const result = await pending
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('adapter')
    expect(text(result)).toContain('changed')
  })
})
