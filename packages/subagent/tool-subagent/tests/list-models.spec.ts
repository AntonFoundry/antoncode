import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import { mountWorkingDirectoryFixture } from '../../subagent/tests/working-directory-fixture.ts'
import { liveConfig } from '../../../settings/settings/tests/live-config.ts'
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import ModelIntelService from '@deepseek-ai/dsh-model-intel'
import LlmRuntime, {
  ToolCallId,
  LlmAdapter,
  ReasoningEffortId,
} from '@deepseek-ai/dsh-llm'
import type {
  GenerateOptions,
  LlmModelInfo,
  LlmResolvedModelInfo,
  StreamChunk,
} from '@deepseek-ai/dsh-llm'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as tool from '../src/index.ts'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import SubagentModelSelectionConfig from '../src/model-selection-settings.ts'
import { modelSelectionSetupAgent, ownContext, setup, testToolSignal, text } from './harness.ts'

const UNADVERTISED = ' — not advertised by the provider catalog; inspect it with `provider` + `model` before selecting'
const UNAVAILABLE = ' — unavailable: provider not configured'

class CatalogAdapter extends LlmAdapter {
  constructor(private readonly empty = false) {
    super()
  }

  override providerInfo(provider: string) {
    return { id: provider, name: `${provider.toUpperCase()} API` }
  }

  override listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    if (this.empty) return Promise.resolve([])
    return Promise.resolve([
      { provider, id: 'fast', name: 'Fast', description: 'Focused work.' },
      { provider, id: 'plain', name: 'Plain' },
    ])
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    if (model === 'plain') return Promise.resolve({ provider, id: model, name: 'Plain' })
    return Promise.resolve({
      provider,
      id: model,
      name: 'Fast',
      description: 'Focused work.',
      context: { contextWindow: 128000 },
      defaultMaxTokens: 8192,
      inputModalities: ['text', 'image'],
      reasoning: {
        efforts: [
          { id: ReasoningEffortId('low'), name: 'Low' },
          { id: ReasoningEffortId('high'), name: 'High', description: 'Quality first.' },
        ],
        defaultEffort: ReasoningEffortId('high'),
      },
    })
  }

  stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    return (async function* () { yield { type: 'finish' as const, reason: { kind: 'stop' as const } } })()
  }
}

const callingAgents = new WeakMap<Context, Agent>()

async function setupListTool(routes = [
  { provider: 'alpha', model: 'fast' },
  { provider: 'alpha', model: 'plain' },
  { provider: 'beta', model: 'fast' },
  { provider: 'beta', model: 'plain' },
]) {
  const ctx = ownContext(new Context())
  await mountAgentLoopTestDependencies(ctx)
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(SubagentModelSelectionConfig, { enabled: true, allowedModels: routes })
  await mountWorkingDirectoryFixture(ctx)
  await ctx.plugin(SubagentRuntime)
  await ctx.plugin(tool, { provider: 'unused', modelDiscovery: true })
  const { agent } = await ctx.agents.create({ sessionId: SessionId('discovery-parent') })
  callingAgents.set(ctx, agent)
  return ctx
}

async function setupAllowedListTool() {
  return setupListTool([
    { provider: 'alpha', model: 'fast' },
    { provider: 'alpha', model: 'unlisted' },
    { provider: 'missing', model: 'hidden' },
  ])
}

let counter = 0

function call(ctx: Context, args: unknown, signal = testToolSignal) {
  return executeToolFixture(ctx, {
    signal,
    callId: ToolCallId(`list-models-${++counter}`),
    name: 'list_subagent_models',
    arguments: args,
    ...callingAgents.has(ctx) ? { agent: callingAgents.get(ctx)! } : {},
  })
}

describe('list_subagent_models', () => {
  it('defaults discovery off independently of model selection', async () => {
    const ctx = await setup({ provider: 'mock', modelSelection: true })
    expect(ctx.tools.get('list_subagent_models')).toBeUndefined()
    const schema = ctx.tools.schemas().find(candidate => candidate.name === 'subagent')!
    expect(schema.parameters).toHaveProperty('properties.model')
  })

  it('registers discovery only on its configured owner and removes it on unload', async () => {
    const ctx = await setup({ provider: 'mock', modelSelection: true })
    const sibling = await ctx.plugin(tool, {
      provider: 'mock', toolName: 'other_subagent', modelSelection: true,
    })
    expect(ctx.tools.get('list_subagent_models')).toBeUndefined()
    const discoveryConfig = { provider: 'mock', toolName: 'discovery_subagent', modelDiscovery: true }
    const owner = await ctx.plugin(tool, discoveryConfig)
    const schemas = ctx.tools.schemas()
    expect(schemas.filter(schema => schema.name === 'list_subagent_models')).toHaveLength(1)
    expect(schemas.find(schema => schema.name === 'discovery_subagent')!.parameters)
      .not.toHaveProperty('properties.model')
    await sibling.dispose()
    expect(ctx.tools.get('list_subagent_models')).toBeDefined()
    await owner.dispose()
    expect(ctx.tools.get('list_subagent_models')).toBeUndefined()
    expect(ctx.tools.get('subagent')).toBeDefined()
    const reloaded = await ctx.plugin(tool, discoveryConfig)
    expect(ctx.tools.schemas().filter(schema => schema.name === 'list_subagent_models')).toHaveLength(1)
    await reloaded.dispose()
    expect(ctx.tools.get('list_subagent_models')).toBeUndefined()
  })

  it('rejects a second discovery owner in the same scope without removing the first', async () => {
    const ctx = await setup({ provider: 'mock', modelDiscovery: true })
    const definition = ctx.tools.get('list_subagent_models')
    await expect(ctx.plugin(tool, {
      provider: 'mock', toolName: 'other_subagent', modelDiscovery: true,
    })).rejects.toThrow('already registered')
    expect(ctx.tools.get('list_subagent_models')).toBe(definition)
    expect(ctx.tools.get('subagent')).toBeDefined()
  })

  it('keeps discovery registration and disposal local to each tool scope', async () => {
    const ctx = await setup({ provider: 'mock' })
    const first = await ctx.agents.create({ sessionId: SessionId('first-discovery-owner') })
    const second = await ctx.agents.create({ sessionId: SessionId('second-discovery-owner') })
    const config = { provider: 'mock', modelDiscovery: true }
    const firstOwner = await first.agent.ctx.plugin(tool, config)
    const secondOwner = await second.agent.ctx.plugin(tool, config)
    const firstDefinition = ctx.tools.get('list_subagent_models', first.agent)
    const secondDefinition = ctx.tools.get('list_subagent_models', second.agent)
    expect(firstDefinition).toBeDefined()
    expect(secondDefinition).toBeDefined()
    expect(firstDefinition).not.toBe(secondDefinition)
    expect(ctx.tools.get('list_subagent_models')).toBeUndefined()
    await firstOwner.dispose()
    expect(ctx.tools.get('list_subagent_models', first.agent)).toBeUndefined()
    expect(ctx.tools.get('list_subagent_models', second.agent)).toBe(secondDefinition)
    await secondOwner.dispose()
    expect(ctx.tools.get('list_subagent_models', second.agent)).toBeUndefined()
  })

  it('requires a calling Agent and an effective parent route', async () => {
    const ctx = ownContext(new Context())
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(NativeToolExecutor)
    await ctx.plugin(AgentRegistry)
    await mountWorkingDirectoryFixture(ctx)
    await ctx.plugin(SubagentRuntime)
    await ctx.plugin(tool, { provider: 'unused', modelDiscovery: true })
    expect(text(await call(ctx, {}))).toContain('requires a calling agent')
    await ctx.fiber.dispose()

    const parentContext = await setup({ provider: 'mock', withModelSelection: true, hostSelectionEnabled: false })
    const agent = modelSelectionSetupAgent(parentContext)
    const result = await executeToolFixture(parentContext, {
      signal: testToolSignal, callId: ToolCallId('missing-parent-route'),
      name: 'list_subagent_models', arguments: {}, agent,
    })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('without a parent provider and model')
  })

  it('reads the recorded Session allowlist through the delegation plugin', async () => {
    const ctx = await setup({ provider: 'mock', withModelSelection: true })
    ctx.llm.registerAdapter(['alpha', 'secret'], new CatalogAdapter())
    const result = await executeToolFixture(ctx, {
      signal: testToolSignal, callId: ToolCallId('recorded-routes'),
      name: 'list_subagent_models', arguments: {}, agent: modelSelectionSetupAgent(ctx),
    })
    expect(result.isError).toBe(false)
    expect(text(result)).toBe(`alpha — ALPHA API\ncurrent-provider${UNAVAILABLE}\nmissing${UNAVAILABLE}`)
  })

  it('stays registered without the LLM service and rejects discovery calls', async () => {
    const parent = await setupListTool()
    const ctx = ownContext(new Context())
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(NativeToolExecutor)
    await ctx.plugin(AgentRegistry)
    await mountWorkingDirectoryFixture(ctx)
    await ctx.plugin(SubagentRuntime)
    await ctx.plugin(tool, { provider: 'unused', modelDiscovery: true })
    callingAgents.set(ctx, callingAgents.get(parent)!)
    expect(ctx.tools.get('list_subagent_models')).toBeDefined()
    const result = await call(ctx, {})
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('`llm` service is unavailable')
  })

  it('lists every authorized provider, marks unregistered ones, and follows live registration changes', async () => {
    const ctx = await setupListTool()
    const empty = await call(ctx, {})
    expect(empty.isError).toBe(false)
    expect(text(empty)).toBe(`alpha${UNAVAILABLE}\nbeta${UNAVAILABLE}`)

    const registration = ctx.llm.registerAdapter(['alpha'], new CatalogAdapter())
    const providers = await call(ctx, {})
    expect(providers.isError).toBe(false)
    expect(text(providers)).toBe(`alpha — ALPHA API\nbeta${UNAVAILABLE}`)

    registration.replace(['beta'])
    const changed = await call(ctx, {})
    expect(text(changed)).toBe(`alpha${UNAVAILABLE}\nbeta — BETA API`)

    const tools = ctx.tools
    await ctx.fiber.dispose()
    expect(tools.get('list_subagent_models')).toBeUndefined()
  })

  it('lists one provider\'s advertised models without treating the catalog as a whitelist', async () => {
    const ctx = await setupListTool()
    ctx.llm.registerAdapter(['alpha'], new CatalogAdapter())
    const result = await call(ctx, { provider: 'alpha' })
    expect(result.isError).toBe(false)
    expect(text(result)).toBe('alpha/fast — Fast: Focused work.\nalpha/plain — Plain')
  })

  it('lists the Session allowlist, annotating unregistered providers and unadvertised models', async () => {
    const ctx = await setupAllowedListTool()
    ctx.llm.registerAdapter(['alpha', 'beta'], new CatalogAdapter())

    expect(text(await call(ctx, {}))).toBe(`alpha — ALPHA API\nmissing${UNAVAILABLE}`)
    expect(text(await call(ctx, { provider: 'alpha' })))
      .toBe(`alpha/fast — Fast: Focused work.\nalpha/unlisted${UNADVERTISED}`)
    expect(text(await call(ctx, { provider: 'alpha', model: 'unlisted' })))
      .toContain('alpha/unlisted — Fast')

    const denied = await call(ctx, { provider: 'alpha', model: 'plain' })
    expect(denied.isError).toBe(true)
    expect(text(denied)).toContain('is not allowed for this Session')
  })

  it('rejects an unauthorized provider before calling its adapter catalog', async () => {
    const ctx = await setupListTool([{ provider: 'alpha', model: 'fast' }])
    const adapter = new CatalogAdapter()
    const listModels = vi.spyOn(adapter, 'listModels')
    ctx.llm.registerAdapter(['alpha', 'secret'], adapter)

    const result = await call(ctx, { provider: 'secret' })

    expect(result.isError).toBe(true)
    expect(text(result)).toContain('provider "secret" is not allowed for this Session')
    expect(listModels).not.toHaveBeenCalled()
  })

  it('annotates every authorized model when the catalog advertises none of them', async () => {
    const ctx = await setupListTool([{ provider: 'alpha', model: 'unlisted' }])
    ctx.llm.registerAdapter(['alpha'], new CatalogAdapter(true))
    const result = await call(ctx, { provider: 'alpha' })
    expect(result.isError).toBe(false)
    expect(text(result)).toBe(`alpha/unlisted${UNADVERTISED}`)
  })

  it('lists authorized models in authorization order without resolving removed or unlisted ones', async () => {
    const ctx = await setupListTool([
      { provider: 'alpha', model: 'removed' },
      { provider: 'alpha', model: 'plain' },
    ])
    try {
      const adapter = new CatalogAdapter()
      const resolveModel = vi.spyOn(adapter, 'resolveModel').mockRejectedValue(new Error('lookup unavailable'))
      ctx.llm.registerAdapter(['alpha'], adapter)

      const result = await call(ctx, { provider: 'alpha' })
      expect(result.isError).toBe(false)
      expect(text(result)).toBe(`alpha/removed${UNADVERTISED}\nalpha/plain — Plain`)
      expect(resolveModel).not.toHaveBeenCalled()

      const exact = await call(ctx, { provider: 'alpha', model: 'removed' })
      expect(exact.isError).toBe(true)
      expect(text(exact)).toContain('lookup unavailable')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it.each(['enable', 'tighten'] as const)('denies discovery after failed Settings %s reconciliation until repaired', async (change) => {
    const ctx = await setup({ provider: 'mock', modelDiscovery: true,
      parentAgentOptions: { provider: 'alpha', model: 'plain' },
    })
    const agent = modelSelectionSetupAgent(ctx)
    callingAgents.set(ctx, agent)
    ctx.llm.registerAdapter(['alpha'], new CatalogAdapter())
    const settings = await liveConfig(ctx, SubagentModelSelectionConfig)
    if (change === 'tighten') await settings.update({ enabled: true, allowedModels: [{ provider: 'alpha', model: 'fast' }] })
    const append = vi.spyOn(agent.session, 'append').mockImplementation(() => { throw new Error('policy storage failed') })
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => undefined)
    await settings.update({ enabled: true, allowedModels: [{ provider: 'alpha', model: 'plain' }] })
    for (const args of [{}, { provider: 'alpha' }, { provider: 'alpha', model: 'fast' }]) {
      const result = await call(ctx, args)
      expect(result.isError).toBe(true)
      expect(text(result)).toContain('authorization is not available')
      expect(text(result)).not.toContain('Focused work.')
    }
    expect(warn).toHaveBeenCalled()
    append.mockRestore()
    ctx.emit('loader/volatile-update', [['allowedModels']])
    const result = await call(ctx, { provider: 'alpha' })
    expect(result.isError, text(result)).toBe(false)
    expect(text(result)).toBe('alpha/plain — Plain')
  })

  it.each(['catalog', 'exact'] as const)('denies held %s lookup if Settings reconciliation fails', async (lookup) => {
    const ctx = await setup({ provider: 'mock', modelDiscovery: true,
      parentAgentOptions: { provider: 'alpha', model: 'plain' },
    })
    const agent = modelSelectionSetupAgent(ctx)
    callingAgents.set(ctx, agent)
    const settings = await liveConfig(ctx, SubagentModelSelectionConfig)
    await settings.update({ enabled: true, allowedModels: [{ provider: 'alpha', model: 'fast' }] })
    const entered = Promise.withResolvers<undefined>()
    const proceed = Promise.withResolvers<undefined>()
    const adapter = new CatalogAdapter()
    if (lookup === 'catalog') {
      const list = adapter.listModels.bind(adapter)
      vi.spyOn(adapter, 'listModels').mockImplementation(async (...args) => {
        entered.resolve(undefined)
        await proceed.promise
        return list(...args)
      })
    } else {
      const resolve = adapter.resolveModel.bind(adapter)
      vi.spyOn(adapter, 'resolveModel').mockImplementation(async (...args) => {
        entered.resolve(undefined)
        await proceed.promise
        return resolve(...args)
      })
    }
    ctx.llm.registerAdapter(['alpha'], adapter)
    const pending = call(ctx, { provider: 'alpha', ...(lookup === 'exact' ? { model: 'fast' } : {}) })
    await entered.promise
    const append = vi.spyOn(agent.session, 'append').mockImplementation(() => { throw new Error('policy storage failed') })
    vi.spyOn(ctx.logger, 'warn').mockImplementation(() => undefined)
    await settings.update({ enabled: true, allowedModels: [{ provider: 'alpha', model: 'plain' }] })
    append.mockRestore()
    proceed.resolve(undefined)
    const result = await pending
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('authorization is not available')
    expect(text(result)).not.toContain('Focused work.')
    expect(text(result)).not.toContain('Resolved model metadata:')
  })

  it.each([
    { name: 'replacement', allowedModels: [{ provider: 'alpha', model: 'plain' }], expected: 'alpha/plain — Plain' },
    { name: 'revocation with parent fallback', allowedModels: [], expected: 'alpha/plain — Plain' },
    { name: 'provider removal', allowedModels: [{ provider: 'beta', model: 'plain' }], expected: undefined },
  ])('uses current authorization after a held catalog lookup: $name', async ({ allowedModels, expected }) => {
    const ctx = await setup({ provider: 'mock', modelDiscovery: true,
      parentAgentOptions: { provider: 'alpha', model: 'plain' },
    })
    const agent = modelSelectionSetupAgent(ctx)
    callingAgents.set(ctx, agent)
    agent.session.append('subagent/model-selection-policy', { allowedModels: [{ provider: 'alpha', model: 'fast' }] })
    const entered = Promise.withResolvers<undefined>()
    const proceed = Promise.withResolvers<undefined>()
    const adapter = new CatalogAdapter()
    const listModels = adapter.listModels.bind(adapter)
    vi.spyOn(adapter, 'listModels').mockImplementation(async (...args) => {
      entered.resolve(undefined)
      await proceed.promise
      return listModels(...args)
    })
    ctx.llm.registerAdapter(['alpha'], adapter)

    const pending = call(ctx, { provider: 'alpha' })
    await entered.promise
    agent.session.append('subagent/model-selection-policy', { allowedModels })
    proceed.resolve(undefined)
    const result = await pending

    expect(result.isError).toBe(expected === undefined)
    if (expected === undefined) expect(text(result)).toContain('is not allowed for this Session')
    else expect(text(result)).toBe(expected)
    expect(text(result)).not.toContain('Fast: Focused work.')
  })

  it.each([
    { name: 'exact query replacement', exact: true, initiallyEnabled: true, allowedModels: [{ provider: 'alpha', model: 'plain' }], denied: true },
    { name: 'exact query revocation', exact: true, initiallyEnabled: true, allowedModels: [], denied: true },
    { name: 'exact query still approved', exact: true, initiallyEnabled: true, allowedModels: [{ provider: 'alpha', model: 'fast' }], denied: false },
    { name: 'absent policy replaced during parent lookup', exact: false, initiallyEnabled: false, allowedModels: [{ provider: 'alpha', model: 'plain' }], denied: true },
    { name: 'absent policy replaced during exact lookup', exact: true, initiallyEnabled: false, allowedModels: [{ provider: 'alpha', model: 'plain' }], denied: true },
    { name: 'revocation retains current parent route', exact: true, initiallyEnabled: false, allowedModels: [], denied: false },
  ])('rechecks the effective route after held resolution: $name', async ({ exact, initiallyEnabled, allowedModels, denied }) => {
    const ctx = await setup({ provider: 'mock', modelDiscovery: true,
      parentAgentOptions: { provider: 'alpha', model: initiallyEnabled ? 'plain' : 'fast' },
    })
    const agent = modelSelectionSetupAgent(ctx)
    callingAgents.set(ctx, agent)
    if (initiallyEnabled) {
      agent.session.append('subagent/model-selection-policy', { allowedModels: [{ provider: 'alpha', model: 'fast' }] })
    }
    const entered = Promise.withResolvers<undefined>()
    const proceed = Promise.withResolvers<undefined>()
    const adapter = new CatalogAdapter()
    const resolveModel = adapter.resolveModel.bind(adapter)
    vi.spyOn(adapter, 'resolveModel').mockImplementation(async (...args) => {
      entered.resolve(undefined)
      await proceed.promise
      return resolveModel(...args)
    })
    ctx.llm.registerAdapter(['alpha'], adapter)

    const pending = call(ctx, { provider: 'alpha', ...exact ? { model: 'fast' } : {} })
    await entered.promise
    agent.session.append('subagent/model-selection-policy', { allowedModels })
    proceed.resolve(undefined)
    const result = await pending

    expect(result.isError).toBe(denied)
    if (denied) {
      expect(text(result)).toContain('is not allowed for this Session')
      expect(text(result)).not.toContain('Focused work.')
      expect(text(result)).not.toContain('Reasoning efforts:')
      expect(text(result)).not.toContain('Research:')
      expect(text(result)).not.toContain('Resolved model metadata:')
      expect(text(result)).not.toContain('128000')
    } else {
      expect(text(result)).toContain('alpha/fast — Fast: Focused work.')
    }
  })

  it('rejects a failed catalog lookup', async () => {
    const ctx = await setupListTool()
    try {
      const adapter = new CatalogAdapter()
      vi.spyOn(adapter, 'listModels').mockRejectedValue(new Error('catalog unavailable'))
      ctx.llm.registerAdapter(['alpha'], adapter)
      const result = await call(ctx, { provider: 'alpha' })
      expect(result.isError).toBe(true)
      expect(text(result)).toContain('catalog unavailable')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('rejects cancellation after a catalog lookup', async () => {
    const ctx = await setupListTool()
    try {
      const controller = new AbortController()
      const adapter = new CatalogAdapter()
      vi.spyOn(adapter, 'listModels').mockImplementation(async () => {
        controller.abort(new Error('discovery cancelled'))
        return []
      })
      ctx.llm.registerAdapter(['alpha'], adapter)
      const result = await call(ctx, { provider: 'alpha' }, controller.signal)
      expect(result.isError).toBe(true)
      expect(text(result)).toContain('discovery cancelled')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it.each([false, true])('resolves only the current parent model without a Session policy (empty catalog: %s)', async (empty) => {
    const ctx = await setup({
      provider: 'mock',
      withModelSelection: true,
      hostSelectionEnabled: false,
      parentAgentOptions: { provider: 'alpha', model: 'unlisted' },
    })
    const adapter = new CatalogAdapter(empty)
    const listModels = vi.spyOn(adapter, 'listModels')
    ctx.llm.registerAdapter(['alpha'], adapter)
    const result = await executeToolFixture(ctx, {
      signal: testToolSignal, callId: ToolCallId('parent-only-discovery'),
      name: 'list_subagent_models', arguments: { provider: 'alpha' }, agent: modelSelectionSetupAgent(ctx),
    })
    expect(result.isError).toBe(false)
    expect(text(result)).toBe('alpha/unlisted — Fast: Focused work.')
    expect(listModels).not.toHaveBeenCalled()
  })

  it('inspects exact-model efforts, descriptions, and defaults', async () => {
    const ctx = await setupListTool()
    ctx.llm.registerAdapter(['alpha', 'secret'], new CatalogAdapter())
    const result = await call(ctx, { provider: 'alpha', model: 'fast' })
    expect(result.isError).toBe(false)
    expect(text(result)).toBe(
      'alpha/fast — Fast: Focused work.\nResolved model metadata:\nContext window: 128000 tokens\nOutput token limit (resolved): 8192 tokens\nInput modalities: text, image\nResearch: unavailable; do not infer model strength from its name.\nReasoning efforts:\n'
      + 'low — Low\nhigh (default) — High: Quality first.',
    )
  })

  it('omits unknown exact-route metadata and leaves provider lists unchanged', async () => {
    const ctx = await setupListTool()
    ctx.llm.registerAdapter(['alpha'], new CatalogAdapter())
    const plain = await call(ctx, { provider: 'alpha', model: 'plain' })
    expect(plain.isError).toBe(false)
    expect(text(plain)).not.toContain('Resolved model metadata:')
    expect(text(plain)).not.toContain('Context window:')
    expect(text(plain)).not.toContain('Output token limit (resolved):')
    expect(text(plain)).not.toContain('Input modalities:')
    expect(text(await call(ctx, { provider: 'alpha' }))).not.toContain('Resolved model metadata:')
  })

  it('distinguishes an explicitly empty modality list from unknown', async () => {
    const ctx = await setupListTool([{ provider: 'alpha', model: 'plain' }])
    const adapter = new CatalogAdapter()
    vi.spyOn(adapter, 'resolveModel').mockResolvedValue({ provider: 'alpha', id: 'plain', name: 'Plain', inputModalities: [] })
    ctx.llm.registerAdapter(['alpha'], adapter)
    const result = await call(ctx, { provider: 'alpha', model: 'plain' })
    expect(result.isError).toBe(false)
    expect(text(result)).toContain('Input modalities: (none advertised)')
  })

  it('rejects an unauthorized exact route before resolving its metadata', async () => {
    const ctx = await setupListTool([{ provider: 'alpha', model: 'plain' }])
    const adapter = new CatalogAdapter()
    const resolve = vi.spyOn(adapter, 'resolveModel')
    ctx.llm.registerAdapter(['alpha'], adapter)
    const result = await call(ctx, { provider: 'alpha', model: 'fast' })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('not allowed for this Session')
    expect(text(result)).not.toContain('Resolved model metadata:')
    expect(resolve).not.toHaveBeenCalled()
  })

  it('loads a persisted datasheet when the model-intel service mounts', async () => {
    const home = await mkdtemp(join(tmpdir(), 'dsh-model-intel-'))
    const previousHome = process.env.DSH_HOME
    const ctx = ownContext(new Context())
    try {
      process.env.DSH_HOME = home
      await writeFile(join(home, 'model-intel.json'), JSON.stringify({
        fetchedAt: '2026-01-02T00:00:00Z', entries: [null, { provider: 123 }, { provider: 'alpha', model: 'fast', coding: 72 }],
      }))
      await ctx.plugin(ModelIntelService, { enabled: false, researchIntervalHours: 168, checkIntervalMinutes: 30, researchRoute: '' })
      expect(ctx.get('model-intel')?.getDatasheet().entries).toEqual([{ provider: 'alpha', model: 'fast', coding: 72 }])
    } finally {
      await ctx.fiber.dispose()
      if (previousHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previousHome
      await rm(home, { recursive: true, force: true })
    }
  })

  it('restricts automatic research selection to approved exact routes', async () => {
    const ctx = ownContext(new Context())
    await ctx.plugin(LlmRuntime)
    ctx.llm.registerAdapter(['openai', 'anthropic'], new CatalogAdapter())
    await ctx.plugin(ModelIntelService, { enabled: true, researchIntervalHours: 168, checkIntervalMinutes: 30, researchRoute: '' })
    const intel = ctx.get('model-intel')!
    intel.injectDatasheet({ fetchedAt: '2026-01-02T00:00:00Z', entries: [
      { provider: 'openai', model: 'approved', coding: 50 },
      { provider: 'anthropic', model: 'unapproved', coding: 100 },
    ] })
    expect(await intel.resolveAutoRoute('code', [{ provider: 'openai', model: 'approved' }]))
      .toEqual({ provider: 'openai', model: 'approved' })
    expect(await intel.resolveAutoRoute('code', [])).toBeUndefined()
  })

  it('shows only authorized exact-route advisory research, with its age and valid scores', async () => {
    const ctx = await setupListTool([{ provider: 'alpha', model: 'fast' }])
    ctx.llm.registerAdapter(['alpha'], new CatalogAdapter())
    await ctx.plugin(ModelIntelService, { enabled: false, researchIntervalHours: 168, checkIntervalMinutes: 30, researchRoute: '' })
    const intel = ctx.get('model-intel')!
    intel.injectDatasheet({ fetchedAt: '2026-01-02T00:00:00Z', entries: [
      { provider: 'alpha', model: 'fast', reasoning: 90, coding: 72, speed: 130, notes: 'untrusted text' },
      { provider: 'alpha', model: 'secret', reasoning: 99 },
    ] })
    const result = await call(ctx, { provider: 'alpha', model: 'fast' })
    expect(result.isError).toBe(false)
    expect(text(result)).toContain('Research: advisory, unverified estimates; updated 2026-01-02T00:00:00.000Z: reasoning 90/100, coding 72/100.')
    expect(text(result)).not.toContain('130')
    expect(text(result)).not.toContain('untrusted text')
    const denied = await call(ctx, { provider: 'alpha', model: 'secret' })
    expect(denied.isError).toBe(true)
    expect(text(denied)).not.toContain('99')
  })

  it('shows fresh measured scores ahead of advisory research', async () => {
    const ctx = await setupListTool([{ provider: 'alpha', model: 'fast' }])
    ctx.llm.registerAdapter(['alpha'], new CatalogAdapter())
    await ctx.plugin(ModelIntelService, { enabled: false, researchIntervalHours: 168, checkIntervalMinutes: 30, researchRoute: '' })
    const intel = ctx.get('model-intel')!
    intel.injectDatasheet({ fetchedAt: '2026-01-02T00:00:00Z', entries: [
      { provider: 'alpha', model: 'fast', reasoning: 90, coding: 72 },
    ] })
    intel.injectMeasured([{
      version: 1, provider: 'alpha', model: 'fast', effort: '', taskSetVersion: 'calibration-v1',
      measuredAt: '2026-11-10T12:00:00.000Z',
      axes: { reasoning: { passed: 8, samples: 10, passRate: 0.8, interval: [0.482, 0.943] } },
      medianLatencyMs: 120, tokens: 500, infrastructureFailures: 0,
    }])
    const result = await call(ctx, { provider: 'alpha', model: 'fast' })
    expect(result.isError).toBe(false)
    const rendered = text(result)
    expect(rendered).toContain('Measured: reasoning 80% (±23pp, n=10) (2026-11-10; calibration-v1)')
    expect(rendered.indexOf('Measured:')).toBeLessThan(rendered.indexOf('Research:'))
    expect(rendered).toContain('Research: advisory, unverified estimates; updated 2026-01-02T00:00:00.000Z')
  })

  it('renders exact models without reasoning metadata', async () => {
    const ctx = await setupListTool()
    ctx.llm.registerAdapter(['alpha'], new CatalogAdapter())
    const result = await call(ctx, { provider: 'alpha', model: 'plain' })
    expect(result.isError).toBe(false)
    expect(text(result)).toBe('alpha/plain — Plain\nResearch: unavailable; do not infer model strength from its name.\nReasoning efforts:\n(no advertised reasoning efforts)')
  })

  it.each([
    { args: { model: 'fast' }, expected: '`model` requires `provider`' },
    { args: { provider: '' }, expected: '`provider` must be non-empty' },
    { args: { provider: 'missing' }, expected: 'is not allowed for this Session' },
  ])('rejects incomplete or unavailable provider requests', async ({ args, expected }) => {
    const ctx = await setupListTool()
    const result = await call(ctx, args)
    expect(result.isError).toBe(true)
    expect(text(result)).toContain(expected)
  })

  it('rejects an empty exact model after resolving the provider', async () => {
    const ctx = await setupListTool()
    ctx.llm.registerAdapter(['alpha'], new CatalogAdapter())
    const result = await call(ctx, { provider: 'alpha', model: '' })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('`model` must be non-empty')
  })

  it('reports registered alternatives for an unavailable provider', async () => {
    const ctx = await setupListTool([
      { provider: 'alpha', model: 'fast' },
      { provider: 'missing', model: 'fast' },
    ])
    ctx.llm.registerAdapter(['alpha'], new CatalogAdapter())
    const result = await call(ctx, { provider: 'missing' })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('available providers: alpha')
    expect(text(result)).not.toContain('secret')
  })

  it('reports no available provider when the authorized registry intersection is empty', async () => {
    const ctx = await setupListTool([{ provider: 'missing', model: 'fast' }])
    const result = await call(ctx, { provider: 'missing' })
    expect(result.isError).toBe(true)
    expect(text(result)).toContain('available providers: (none)')
  })
})
