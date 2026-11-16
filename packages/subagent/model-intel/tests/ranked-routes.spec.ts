import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmProviderInfo, StreamChunk } from '@deepseek-ai/dsh-llm'
import ModelIntelService from '../src/index.ts'

class MetadataOnlyAdapter extends LlmAdapter {
  constructor(private readonly authConfigured?: boolean) { super() }
  override providerInfo(id: string): LlmProviderInfo {
    return { id, name: id, ...this.authConfigured === undefined ? {} : { authConfigured: this.authConfigured } }
  }
  stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    throw new Error('ranking must not stream')
  }
  override resolveModel(): never { throw new Error('ranking must not resolve model metadata') }
}

describe('ranked approved routes', () => {
  it('orders scored routes, excludes ineligible routes, and deduplicates without changing the winner', async () => {
    const ctx = new Context()
    try {
      await ctx.plugin(LlmRuntime)
      ctx.llm.registerAdapter(['allowed'], new MetadataOnlyAdapter())
      ctx.llm.registerAdapter(['disabled'], new MetadataOnlyAdapter(false))
      await ctx.plugin(ModelIntelService)
      const intel = ctx.get('model-intel')!
      const entries = [
        { provider: 'allowed', model: 'duplicate', coding: 10 },
        { provider: 'allowed', model: 'second', coding: 80 },
        { provider: 'allowed', model: 'duplicate', coding: 90 },
        { provider: 'allowed', model: 'tie', coding: 80 },
        { provider: 'allowed', model: 'zero', coding: 0 },
        { provider: 'allowed', model: 'unknown' },
        { provider: 'allowed', model: 'invalid', coding: 101 },
        { provider: 'allowed', model: 'not-approved', coding: 100 },
        { provider: 'disabled', model: 'not-configured', coding: 100 },
        { provider: 'missing', model: 'not-registered', coding: 100 },
      ]
      intel.injectDatasheet({ fetchedAt: '', entries })
      const approved = [...entries, entries[2]!].filter(entry => entry.model !== 'not-approved')
      const ranked = await intel.rankAutoRoutes('implement code', approved)
      expect(ranked).toEqual([
        { provider: 'allowed', model: 'duplicate' },
        { provider: 'allowed', model: 'second' },
        { provider: 'allowed', model: 'tie' },
        { provider: 'allowed', model: 'zero' },
      ])
      expect(await intel.resolveAutoRoute('implement code', approved)).toEqual(ranked[0])
      ranked[0]!.model = 'modified'
      expect((await intel.rankAutoRoutes('implement code', approved))[0]?.model).toBe('duplicate')
    } finally { await ctx.fiber.dispose() }
  })

  it('preserves datasheet tie order and exact provider/model pairs', async () => {
    const ctx = new Context()
    try {
      await ctx.plugin(LlmRuntime)
      ctx.llm.registerAdapter(['one', 'two'], new MetadataOnlyAdapter())
      await ctx.plugin(ModelIntelService)
      const intel = ctx.get('model-intel')!
      const routes = [{ provider: 'two', model: 'same' }, { provider: 'one', model: 'same' }]
      intel.injectDatasheet({ fetchedAt: '', entries: routes.map(route => ({ ...route, reasoning: 55 })) })
      expect(await intel.rankAutoRoutes('review code', routes)).toEqual(routes)
      expect(await intel.rankAutoRoutes('no matching words', routes)).toEqual([])
      expect(await intel.rankAutoRoutes('review', [])).toEqual([])
    } finally { await ctx.fiber.dispose() }
  })

  it('returns an empty list when disabled or no LLM service exists', async () => {
    const ctx = new Context()
    try {
      await ctx.plugin(ModelIntelService, { enabled: false })
      const intel = ctx.get('model-intel')!
      const route = { provider: 'one', model: 'model' }
      intel.injectDatasheet({ fetchedAt: '', entries: [{ ...route, coding: 100 }] })
      expect(await intel.rankAutoRoutes('code', [route])).toEqual([])
    } finally { await ctx.fiber.dispose() }
    const other = new Context()
    try {
      await other.plugin(ModelIntelService)
      const intel = other.get('model-intel')!
      const route = { provider: 'one', model: 'model' }
      intel.injectDatasheet({ fetchedAt: '', entries: [{ ...route, coding: 100 }] })
      expect(await intel.rankAutoRoutes('code', [route])).toEqual([])
    } finally { await other.fiber.dispose() }
  })
})
