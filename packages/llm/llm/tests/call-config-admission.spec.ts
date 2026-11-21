import { describe, expect, it, vi } from 'vitest'
import { Context, FiberState } from '@deepseek-ai/cordis'
import LlmRuntime, { LlmAdapter, LlmError } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm'

class HeldAdapter extends LlmAdapter {
  readonly entered = Promise.withResolvers<undefined>()
  readonly proceed = Promise.withResolvers<undefined>()
  constructor(private readonly fail = false) { super() }
  override async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    this.entered.resolve(undefined)
    await this.proceed.promise
    if (this.fail) throw new LlmError('unavailable', 'MODEL_UNAVAILABLE')
    return { provider, id: model, name: model }
  }
  override async * stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {}
}

const config = { provider: 'test', model: 'one' }

describe('registration-bound call metadata admission', () => {
  it('resolves a frozen config and detects replacement at the caller cutoff', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    const adapter = new HeldAdapter()
    const registration = ctx.llm.registerAdapter(['test'], adapter)
    const admission = ctx.llm.captureCallConfigAdmission('test')
    adapter.proceed.resolve(undefined)
    const resolved = await admission.resolve(config)
    expect(resolved).toEqual(config)
    expect(Object.isFrozen(resolved)).toBe(true)
    expect(() => { admission.assertCurrent() }).not.toThrow()
    registration.replace(['test'])
    expect(() => { admission.assertCurrent() }).toThrow('changed during metadata evaluation')
    await ctx.fiber.dispose()
  })

  it.each([false, true])('rejects replacement during metadata, even on failure: %s', async (fail) => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    const adapter = new HeldAdapter(fail)
    const registration = ctx.llm.registerAdapter(['test'], adapter)
    const admission = ctx.llm.captureCallConfigAdmission('test')
    const pending = admission.resolve(config)
    await adapter.entered.promise
    registration.replace([])
    registration.replace(['test'])
    adapter.proceed.resolve(undefined)
    await expect(pending).rejects.toMatchObject({ code: 'LLM_ADAPTER_CHANGED' })
    await ctx.fiber.dispose()
  })

  it('uses the live catalog at UNKNOWN_MODEL completion without pinning it', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    const entered = Promise.withResolvers<undefined>()
    const proceed = Promise.withResolvers<undefined>()
    class UnknownAdapter extends LlmAdapter {
      override async resolveModel(): Promise<LlmResolvedModelInfo> {
        entered.resolve(undefined)
        await proceed.promise
        throw new LlmError('unknown', 'UNKNOWN_MODEL')
      }
      override async * stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {}
    }
    try {
      ctx.llm.registerAdapter(['test'], new UnknownAdapter())
      let maxTokens = 101
      ctx.llm.registerModelCatalog('test', 'test', async () => [{ id: 'one', name: 'One', maxTokens }])
      await ctx.llm.refreshModelCatalogs()
      const admission = ctx.llm.captureCallConfigAdmission('test')
      const pending = admission.resolve(config)
      await entered.promise
      maxTokens = 202
      await ctx.llm.refreshModelCatalogs()
      proceed.resolve(undefined)
      await expect(pending).resolves.toMatchObject({ provider: 'test', model: 'one', maxTokens: 202 })
      maxTokens = 303
      await ctx.llm.refreshModelCatalogs()
      expect(() => { admission.assertCurrent() }).not.toThrow()
    } finally {
      proceed.resolve(undefined)
      await ctx.fiber.dispose()
    }
  })

  it('preserves metadata failures while current and rejects mismatched providers', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    const adapter = new HeldAdapter(true)
    ctx.llm.registerAdapter(['test'], adapter)
    const admission = ctx.llm.captureCallConfigAdmission('test')
    await expect(admission.resolve({ ...config, provider: 'other' })).rejects.toMatchObject({ code: 'INVALID_ARGS' })
    adapter.proceed.resolve(undefined)
    await expect(admission.resolve(config)).rejects.toMatchObject({ code: 'MODEL_UNAVAILABLE' })
    await ctx.fiber.dispose()
  })

  it('uses the captured model and config even if the caller mutates its input', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    const adapter = new HeldAdapter()
    ctx.llm.registerAdapter(['test'], adapter)
    const admission = ctx.llm.captureCallConfigAdmission('test')
    const candidate = { ...config }
    const pending = admission.resolve(candidate)
    await adapter.entered.promise
    candidate.model = 'other'
    adapter.proceed.resolve(undefined)
    await expect(pending).resolves.toMatchObject({ model: 'one' })
    await ctx.fiber.dispose()
  })

  it('rejects after service disposal and replacement', async () => {
    const ctx = new Context()
    const owner = await ctx.plugin(LlmRuntime)
    const adapter = new HeldAdapter()
    ctx.llm.registerAdapter(['test'], adapter)
    const admission = ctx.llm.captureCallConfigAdmission('test')
    const pending = admission.resolve(config)
    await adapter.entered.promise
    await owner.dispose()
    await ctx.plugin(LlmRuntime)
    ctx.llm.registerAdapter(['test'], new HeldAdapter())
    adapter.proceed.resolve(undefined)
    await expect(pending).rejects.toMatchObject({ code: 'LLM_ADAPTER_CHANGED' })
    expect(() => { admission.assertCurrent() }).toThrow('changed during metadata evaluation')
    await ctx.fiber.dispose()
  })

  it.each(['service', 'adapter'] as const)('rejects an unloading %s owner before cleanup runs', async (which) => {
    const ctx = new Context()
    const service = await ctx.plugin(LlmRuntime)
    const adapter = new HeldAdapter()
    const hold = Promise.withResolvers<undefined>()
    const owner = await ctx.plugin({ name: 'test-adapter-owner', inject: ['llm'], apply(inner: Context) {
      inner.llm.registerAdapter(['test'], adapter)
      inner.effect(() => async () => { await hold.promise })
    } })
    const admission = ctx.llm.captureCallConfigAdmission('test')
    const pending = admission.resolve(config)
    await adapter.entered.promise
    const target = which === 'service' ? service : owner
    const restart = target.restart()
    try {
      expect(target.state).toBe(FiberState.UNLOADING)
      expect(() => { ctx.llm.captureCallConfigAdmission('test') }).toThrow('changed during metadata evaluation')
      adapter.proceed.resolve(undefined)
      await expect(pending).rejects.toMatchObject({ code: 'LLM_ADAPTER_CHANGED' })
    } finally {
      hold.resolve(undefined)
      adapter.proceed.resolve(undefined)
      await restart
      await ctx.fiber.dispose()
    }
  })

  it('rejects while an adapter ancestor is unloading', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    const adapter = new HeldAdapter()
    const hold = Promise.withResolvers<undefined>()
    const parent = await ctx.plugin({ name: 'adapter-parent', apply(inner: Context) {
      inner.plugin({ name: 'nested-adapter', inject: ['llm'], apply(child: Context) {
        child.llm.registerAdapter(['test'], adapter)
      } })
      inner.effect(() => async () => { await hold.promise })
    } })
    await vi.waitFor(() => { expect(ctx.llm.listProviders()).toHaveLength(1) })
    const admission = ctx.llm.captureCallConfigAdmission('test')
    const pending = admission.resolve(config)
    await adapter.entered.promise
    const restart = parent.restart()
    try {
      expect(parent.state).toBe(FiberState.UNLOADING)
      expect(() => { ctx.llm.captureCallConfigAdmission('test') }).toThrow('changed during metadata evaluation')
      adapter.proceed.resolve(undefined)
      await expect(pending).rejects.toMatchObject({ code: 'LLM_ADAPTER_CHANGED' })
    } finally {
      hold.resolve(undefined)
      adapter.proceed.resolve(undefined)
      await restart
      await ctx.fiber.dispose()
    }
  })

  it('permits metadata admission during a caller plugin initialization', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    const adapter = new HeldAdapter()
    ctx.llm.registerAdapter(['test'], adapter)
    adapter.proceed.resolve(undefined)
    let state: FiberState | undefined
    let result: unknown
    await ctx.plugin({ name: 'metadata-init', inject: ['llm'], async apply(inner: Context) {
      state = inner.fiber.state
      result = await inner.llm.captureCallConfigAdmission('test').resolve(config)
    } })
    expect(state).toBe(FiberState.LOADING)
    expect(result).toMatchObject(config)
    await ctx.fiber.dispose()
  })

  it('rejects a provider changed by a config accessor during cloning', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    const adapter = new HeldAdapter()
    ctx.llm.registerAdapter(['test'], adapter)
    const admission = ctx.llm.captureCallConfigAdmission('test')
    let reads = 0
    const candidate = { get provider() { reads++; return reads === 1 ? 'test' : 'other' }, model: 'one' }
    adapter.proceed.resolve(undefined)
    await expect(admission.resolve(candidate)).resolves.toMatchObject({ provider: 'test' })
    expect(reads).toBe(1)
    await ctx.fiber.dispose()
  })

  it('gives cancellation precedence after an adapter replacement', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    const adapter = new HeldAdapter(true)
    const registration = ctx.llm.registerAdapter(['test'], adapter)
    const admission = ctx.llm.captureCallConfigAdmission('test')
    const controller = new AbortController()
    const pending = admission.resolve(config, controller.signal)
    await adapter.entered.promise
    registration.replace(['test'])
    const reason = new Error('cancelled')
    controller.abort(reason)
    adapter.proceed.resolve(undefined)
    await expect(pending).rejects.toBe(reason)
    await ctx.fiber.dispose()
  })
})
