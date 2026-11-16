import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { isAgentLoopRequest, LlmAdapter, markAgentLoopRequest } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm'

class HeldAdapter extends LlmAdapter {
  readonly entered = Promise.withResolvers<undefined>()
  readonly proceed = Promise.withResolvers<undefined>()
  readonly requests: GenerateOptions[] = []
  override async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    this.entered.resolve(undefined)
    await this.proceed.promise
    return { provider, id: model, name: model }
  }
  override async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    yield { type: 'finish', reason: { kind: 'completed' } }
  }
}

async function collect(stream: AsyncIterable<StreamChunk>): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

const request = () => ({ provider: 'test', model: 'model', messages: [] })

describe('process-local route checks', () => {
  it('denies before the waterfall, including without a registered adapter', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    const middleware = vi.fn(() => (async function* () {})())
    ctx.on('llm/stream', middleware)
    const denied = new Error('route denied')
    expect(() => ctx.llm.stream(request(), () => { throw denied })).toThrow(denied)
    expect(middleware).not.toHaveBeenCalled()
    await ctx.fiber.dispose()
  })

  it('rechecks after async preparation and propagates denial without a finish chunk', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    const adapter = new HeldAdapter()
    ctx.llm.registerAdapter(['test'], adapter)
    const denied = new Error('revoked')
    let allowed = true
    const check = vi.fn(() => { if (!allowed) throw denied })
    const stream = ctx.llm.stream(request(), check)
    const result = collect(stream)
    await adapter.entered.promise
    allowed = false
    adapter.proceed.resolve(undefined)
    await expect(result).rejects.toBe(denied)
    expect(check).toHaveBeenCalledTimes(2)
    expect(adapter.requests).toHaveLength(0)
    await ctx.fiber.dispose()
  })

  it('checks the same immutable route the adapter receives', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    const adapter = new HeldAdapter()
    adapter.proceed.resolve(undefined)
    ctx.llm.registerAdapter(['test'], adapter)
    const seen: Array<Readonly<{ provider: string; model: string }>> = []
    ctx.on('llm/stream', (options, next) => {
      Reflect.set(options, 'model', 'other')
      expect(options.model).toBe('model')
      return next()
    })
    await collect(ctx.llm.stream(request(), (route) => { expect(Object.isFrozen(route)).toBe(true); seen.push(route) }))
    expect(seen).toEqual([{ provider: 'test', model: 'model' }, { provider: 'test', model: 'model' }])
    expect(adapter.requests[0]).toMatchObject(seen[1]!)
    await ctx.fiber.dispose()
  })

  it('preserves the identity and marker of a frozen loop request', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    const adapter = new HeldAdapter()
    adapter.proceed.resolve(undefined)
    ctx.llm.registerAdapter(['test'], adapter)
    const original = markAgentLoopRequest(Object.freeze(request()))
    ctx.on('llm/stream', (options, next) => {
      expect(options).toBe(original)
      expect(isAgentLoopRequest(options)).toBe(true)
      return next()
    })
    await collect(ctx.llm.stream(original, () => undefined))
    await ctx.fiber.dispose()
  })

  it('rejects route mutation performed by the first check', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    const input = request()
    const middleware = vi.fn(() => (async function* () {})())
    ctx.on('llm/stream', middleware)
    expect(() => ctx.llm.stream(input, () => { input.model = 'changed' })).toThrow('route changed during authorization')
    expect(middleware).not.toHaveBeenCalled()
    await ctx.fiber.dispose()
  })

  it('honors cancellation before a check and after preparation', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    const adapter = new HeldAdapter()
    ctx.llm.registerAdapter(['test'], adapter)
    const early = new AbortController()
    const reason = new Error('cancelled')
    early.abort(reason)
    const check = vi.fn()
    expect(() => ctx.llm.stream({ ...request(), signal: early.signal }, check)).toThrow(reason)
    expect(check).not.toHaveBeenCalled()
    const controller = new AbortController()
    const pending = collect(ctx.llm.stream({ ...request(), signal: controller.signal }, check))
    await adapter.entered.promise
    controller.abort(reason)
    adapter.proceed.resolve(undefined)
    await expect(pending).rejects.toBe(reason)
    expect(adapter.requests).toHaveLength(0)
    await ctx.fiber.dispose()
  })

  it('supports prepared calls and leaves omitted checks unchanged', async () => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    const adapter = new HeldAdapter()
    adapter.proceed.resolve(undefined)
    ctx.llm.registerAdapter(['test'], adapter)
    const prepared = await ctx.llm.prepareCall({ provider: 'test', model: 'model' })
    const check = vi.fn()
    await collect(prepared.stream({ ...prepared.config, messages: [] }, check))
    expect(check).toHaveBeenCalledTimes(2)
    await collect(ctx.llm.stream(request()))
    expect(adapter.requests).toHaveLength(2)
    await ctx.fiber.dispose()
  })
})
