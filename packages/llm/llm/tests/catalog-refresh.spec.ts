import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, {
  CatalogRefresher,
  DEFAULT_CATALOG_REFRESH_MS,
  LlmAdapter,
  LlmError,
  resolveCatalogRefreshMs,
} from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmCatalogModel, LlmModelInfo, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm'

/** Adapter whose catalog is fixed, so a merge is the only thing that can add ids. */
class CatalogAdapter extends LlmAdapter {
  constructor(private readonly declared: readonly LlmModelInfo[]) {
    super()
  }

  override listModels(): Promise<readonly LlmModelInfo[]> {
    return Promise.resolve(this.declared)
  }

  override resolveModel(_provider: string, model: string): Promise<LlmResolvedModelInfo> {
    // Mirrors a real adapter: an id outside its own catalog cannot be described.
    return Promise.reject(new LlmError(`unknown model "${model}"`, 'UNKNOWN_MODEL'))
  }

  async * stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    throw new Error('not exercised')
  }
}

const model = (id: string, name = id): LlmCatalogModel => ({ id, name })

afterEach(() => { vi.useRealTimers() })

describe('catalog refresh interval validation', () => {
  it('defaults to one hour and rejects values a timer cannot hold', () => {
    expect(resolveCatalogRefreshMs(undefined)).toBe(DEFAULT_CATALOG_REFRESH_MS)
    expect(DEFAULT_CATALOG_REFRESH_MS).toBe(3_600_000)
    expect(resolveCatalogRefreshMs(3_600_000)).toBe(3_600_000)
    expect(() => resolveCatalogRefreshMs(0)).toThrow(/positive integer/)
    expect(() => resolveCatalogRefreshMs(1.5)).toThrow(/positive integer/)
    expect(() => resolveCatalogRefreshMs(Number.MAX_SAFE_INTEGER)).toThrow(/positive integer/)
  })
})

describe('CatalogRefresher', () => {
  const setup = (config = {}): { refresher: CatalogRefresher; ctx: Context } => {
    const ctx = new Context()
    return { refresher: new CatalogRefresher(ctx, config), ctx }
  }

  it('notifies consumers after both initial and recurring scheduled catalog changes', async () => {
    vi.useFakeTimers()
    const ctx = new Context()
    try {
      await ctx.plugin(LlmRuntime, { catalogInitialDelayMs: 0, catalogRefreshMs: 100 })
      let ids = ['previous']
      const changed: string[] = []
      ctx.on('llm/models-updated', (provider) => { changed.push(provider) })
      ctx.llm.registerModelCatalog('route', 'vendor', async () => ids.map(id => model(id)))

      await vi.advanceTimersByTimeAsync(0)
      expect(changed).toEqual(['route'])
      ids = ['latest', 'previous']
      await vi.advanceTimersByTimeAsync(100)
      expect(changed).toEqual(['route', 'route'])
      expect(ctx.llm.catalog('route').catalog?.models.map(entry => entry.id)).toEqual(ids)
      await vi.advanceTimersByTimeAsync(100)
      expect(changed).toHaveLength(2)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('shares one fetch between two routes on the same upstream', async () => {
    const { refresher } = setup()
    const fetchModels = vi.fn(async () => [model('a')])
    refresher.register('api-key-route', 'vendor', fetchModels)
    refresher.register('subscription-route', 'vendor', fetchModels)
    await refresher.refresh('vendor')
    // One fetch for both routes: the mount fetch, which this refresh joined.
    expect(fetchModels).toHaveBeenCalledTimes(1)
    // Both routes answer from the one listing: the user's common list.
    expect(refresher.routeState('api-key-route').catalog?.models.map(m => m.id)).toEqual(['a'])
    expect(refresher.routeState('subscription-route').catalog?.models.map(m => m.id)).toEqual(['a'])
  })

  it('joins an in-flight refresh instead of issuing a second request', async () => {
    const { refresher } = setup()
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => { release = resolve })
    const fetchModels = vi.fn(async () => {
      await gate
      return [model('a')]
    })
    refresher.register('route', 'vendor', fetchModels)
    const first = refresher.refresh('vendor')
    // A concurrent reader joins the same request rather than paying a second.
    const second = refresher.refresh('vendor')
    release?.()
    await Promise.all([first, second])
    expect(fetchModels).toHaveBeenCalledTimes(1)
  })

  it('keeps the last known listing when a refresh fails, warning once per streak', async () => {
    const { refresher, ctx } = setup()
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => undefined)
    let fail = false
    refresher.register('route', 'vendor', async () => {
      if (fail) throw new Error('network down')
      return [model('a')]
    })
    await refresher.refresh('vendor')
    fail = true
    await refresher.refresh('vendor')
    // A failure must never empty the picker.
    expect(refresher.routeState('route').catalog?.models.map(m => m.id)).toEqual(['a'])
    expect(refresher.routeState('route').failure).toBe('network down')
    await refresher.refresh('vendor')
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('treats an empty listing as a failure rather than emptying the catalog', async () => {
    const { refresher, ctx } = setup()
    vi.spyOn(ctx.logger, 'warn').mockImplementation(() => undefined)
    let empty = false
    refresher.register('route', 'vendor', async () => (empty ? [] : [model('a')]))
    await refresher.refresh('vendor')
    empty = true
    const outcome = await refresher.refresh('vendor')
    expect(outcome.models).toBeUndefined()
    expect(refresher.routeState('route').catalog?.models.map(m => m.id)).toEqual(['a'])
  })

  it('reports a changed upstream and stays silent when nothing moved', async () => {
    const { refresher } = setup()
    let ids = ['a']
    refresher.register('route', 'vendor', async () => ids.map(id => model(id)))
    await refresher.refresh('vendor')
    expect(await refresher.refreshAll()).toEqual([])
    ids = ['a', 'b']
    expect(await refresher.refreshAll()).toEqual(['vendor'])
  })

  it('refuses one route following two different upstreams', () => {
    const { refresher } = setup()
    refresher.register('route', 'vendor-a', async () => [])
    expect(() => refresher.register('route', 'vendor-b', async () => []))
      .toThrow(/already follows upstream "vendor-a"/)
  })

  it('forgets an upstream once nothing observable remains', async () => {
    const { refresher } = setup()
    const release = refresher.register('route', 'vendor', async () => [model('a')])
    await refresher.refresh('vendor')
    expect(refresher.routeState('route').catalog).toBeDefined()
    release()
    expect(refresher.routeState('route').catalog).toBeUndefined()
  })
})

describe('live catalog merge in listModels', () => {
  const route = async (declared: readonly LlmModelInfo[]) => {
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    ctx.llm.registerAdapter(['vendor'], new CatalogAdapter(declared))
    return ctx
  }

  it('adds live-only ids after the adapter entries and keeps undisclosed capacities unknown', async () => {
    const ctx = await route([{ provider: 'vendor', id: 'known', name: 'Known', inputModalities: ['text', 'image'] }])
    ctx.llm.registerModelCatalog('vendor', 'vendor', async () => [
      model('known', 'Known (live)'),
      { id: 'live-only', name: 'Live Only', contextWindow: 200_000 },
    ])
    await ctx.llm.refreshModelCatalogs()
    const models = await ctx.llm.listModels('vendor')
    expect(models.map(item => item.id)).toEqual(['known', 'live-only'])
    // The adapter entry survives: a listing must not downgrade known facts.
    expect(models[0]?.inputModalities).toEqual(['text', 'image'])
    expect(await ctx.llm.resolveModelInfo('vendor', 'live-only')).toMatchObject({
      id: 'live-only',
      name: 'Live Only',
      context: { contextWindow: 200_000 },
    })
  })

  it.each([
    new LlmError('credentials rejected', 'AUTH'),
    new LlmError('invalid configuration', 'INVALID_CONFIG'),
    new LlmError('model unavailable', 'MODEL_UNAVAILABLE'),
    new Error('unexpected adapter failure'),
    Object.assign(new Error('aborted'), { name: 'AbortError' }),
    { code: 'UNKNOWN_MODEL', message: 'untrusted lookalike' },
  ])('propagates non-UNKNOWN_MODEL adapter failures even for a live model: $message', async (failure) => {
    const ctx = await route([])
    try {
      const adapter = new CatalogAdapter([])
      vi.spyOn(adapter, 'resolveModel').mockRejectedValue(failure)
      const release = ctx.llm.registerAdapter(['other'], adapter)
      ctx.llm.registerModelCatalog('other', 'other', async () => [model('live-only')])
      await ctx.llm.refreshModelCatalogs()
      await expect(ctx.llm.resolveModelInfo('other', 'live-only')).rejects.toBe(failure)
      release()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('does not mask invalid adapter metadata with a live catalog entry', async () => {
    const ctx = await route([])
    try {
      const adapter = new CatalogAdapter([])
      vi.spyOn(adapter, 'resolveModel').mockImplementation(() => Promise.resolve({ provider: 'other', id: 'wrong', name: 'Wrong' }))
      ctx.llm.registerAdapter(['other'], adapter)
      ctx.llm.registerModelCatalog('other', 'other', async () => [model('live-only')])
      await ctx.llm.refreshModelCatalogs()
      await expect(ctx.llm.resolveModelInfo('other', 'live-only')).rejects.toMatchObject({ code: 'INVALID_MODEL_INFO' })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('propagates UNKNOWN_MODEL unchanged when no exact live entry exists', async () => {
    const ctx = await route([])
    try {
      ctx.llm.registerModelCatalog('vendor', 'vendor', async () => [model('different')])
      await ctx.llm.refreshModelCatalogs()
      await expect(ctx.llm.resolveModelInfo('vendor', 'missing')).rejects.toMatchObject({ code: 'UNKNOWN_MODEL' })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('honors cancellation even if an adapter returns UNKNOWN_MODEL after abort', async () => {
    const ctx = await route([])
    try {
      const adapter = new CatalogAdapter([])
      const entered = Promise.withResolvers<undefined>()
      const release = Promise.withResolvers<undefined>()
      vi.spyOn(adapter, 'resolveModel').mockImplementation(async () => {
        entered.resolve(undefined)
        await release.promise
        throw new LlmError('unknown', 'UNKNOWN_MODEL')
      })
      ctx.llm.registerAdapter(['other'], adapter)
      ctx.llm.registerModelCatalog('other', 'other', async () => [model('live-only')])
      await ctx.llm.refreshModelCatalogs()
      const controller = new AbortController()
      const reason = new Error('lookup cancelled')
      const pending = ctx.llm.resolveModelInfo('other', 'live-only', controller.signal)
      await entered.promise
      controller.abort(reason)
      release.resolve(undefined)
      await expect(pending).rejects.toBe(reason)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('does not call the adapter with an already-aborted signal', async () => {
    const ctx = await route([])
    try {
      const adapter = new CatalogAdapter([])
      const resolveModel = vi.spyOn(adapter, 'resolveModel')
      ctx.llm.registerAdapter(['other'], adapter)
      const controller = new AbortController()
      const reason = new Error('already cancelled')
      controller.abort(reason)
      await expect(ctx.llm.resolveModelInfo('other', 'live-only', controller.signal)).rejects.toBe(reason)
      expect(resolveModel).not.toHaveBeenCalled()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('honors cancellation when an adapter resolves successfully after abort', async () => {
    const ctx = await route([])
    try {
      const adapter = new CatalogAdapter([])
      const entered = Promise.withResolvers<undefined>()
      const release = Promise.withResolvers<undefined>()
      vi.spyOn(adapter, 'resolveModel').mockImplementation(async () => {
        entered.resolve(undefined)
        await release.promise
        return { provider: 'other', id: 'live-only', name: 'Live Only' }
      })
      ctx.llm.registerAdapter(['other'], adapter)
      const controller = new AbortController()
      const reason = new Error('lookup cancelled')
      const pending = ctx.llm.resolveModelInfo('other', 'live-only', controller.signal)
      await entered.promise
      controller.abort(reason)
      release.resolve(undefined)
      await expect(pending).rejects.toBe(reason)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('leaves the adapter catalog untouched when the refresh never succeeded', async () => {
    const ctx = await route([{ provider: 'vendor', id: 'known', name: 'Known' }])
    ctx.llm.registerModelCatalog('vendor', 'vendor', async () => { throw new Error('offline') })
    const models = await ctx.llm.listModels('vendor')
    expect(models.map(item => item.id)).toEqual(['known'])
  })

  it('emits llm/models-updated only for the routes whose upstream actually changed', async () => {
    const ctx = await route([{ provider: 'vendor', id: 'known', name: 'Known' }])
    const changed: string[] = []
    ctx.on('llm/models-updated', (provider) => { changed.push(provider) })
    let ids = ['known']
    ctx.llm.registerModelCatalog('vendor', 'vendor', async () => ids.map(id => model(id)))
    await ctx.llm.refreshModelCatalogs()
    changed.length = 0
    expect(await ctx.llm.refreshModelCatalogs()).toEqual([])
    expect(changed).toEqual([])
    ids = ['known', 'added']
    expect(await ctx.llm.refreshModelCatalogs()).toEqual(['vendor'])
    expect(changed).toEqual(['vendor'])
  })

  it('withdraws a disposed source so the route stops advertising its ids', async () => {
    const ctx = await route([{ provider: 'vendor', id: 'known', name: 'Known' }])
    const release = ctx.llm.registerModelCatalog('vendor', 'vendor', async () => [model('live-only')])
    await ctx.llm.refreshModelCatalogs()
    expect((await ctx.llm.listModels('vendor')).map(item => item.id)).toContain('live-only')
    release()
    expect((await ctx.llm.listModels('vendor')).map(item => item.id)).toEqual(['known'])
  })
})
