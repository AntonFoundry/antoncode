import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmProviderInfo, StreamChunk } from '@deepseek-ai/dsh-llm'
import { describe, expect, it } from 'vitest'
import ModelIntelService from '../src/index.ts'
import type { CalibrationRecord } from '../src/calibration-store.ts'
import { axisScore } from '../src/calibration-store.ts'

/** Ranking-only adapter: no stream or model resolution may be called. */
class MetadataOnlyAdapter extends LlmAdapter {
  override providerInfo(id: string): LlmProviderInfo { return { id, name: id } }
  stream(_options: GenerateOptions): AsyncIterable<StreamChunk> { throw new Error('ranking must not stream') }
  override resolveModel(): never { throw new Error('ranking must not resolve model metadata') }
}

/** Build one measured record with a single coding score. */
const measured = (model: string, coding: number): CalibrationRecord => ({
  version: 1, provider: 'allowed', model, effort: '', taskSetVersion: 'calibration-v1',
  measuredAt: new Date().toISOString(), axes: { coding: axisScore(Math.round(coding / 10), 10) },
  medianLatencyMs: 100, tokens: 100, infrastructureFailures: 0,
})

const routes = [{ provider: 'allowed', model: 'estimated-best' }, { provider: 'allowed', model: 'measured-best' }]

/** Mount a fresh ranking context with both candidate routes registered. */
async function rankingContext(
  config?: { calibrationPreferred: boolean },
): Promise<{ ctx: Context; intel: InstanceType<typeof ModelIntelService> }> {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  ctx.llm.registerAdapter(['allowed'], new MetadataOnlyAdapter())
  await ctx.plugin(ModelIntelService, config)
  const intel = ctx.get('model-intel')!
  intel.injectDatasheet({ fetchedAt: '', entries: [
    { provider: 'allowed', model: 'estimated-best', coding: 95 },
    { provider: 'allowed', model: 'measured-best', coding: 20 },
  ] })
  return { ctx, intel }
}

describe('measured automatic ranking', () => {
  it('prefers fresh measured pass rates over advisory estimates', async () => {
    const { ctx, intel } = await rankingContext()
    try {
      expect(await intel.rankAutoRoutes('implement code', routes))
        .toEqual([{ provider: 'allowed', model: 'estimated-best' }, { provider: 'allowed', model: 'measured-best' }])
      intel.injectMeasured([measured('measured-best', 100)])
      expect(await intel.rankAutoRoutes('implement code', routes))
        .toEqual([{ provider: 'allowed', model: 'measured-best' }, { provider: 'allowed', model: 'estimated-best' }])
      expect(intel.measuredRecord('allowed', 'measured-best')?.axes.coding?.passRate).toBe(1)
      expect(intel.measuredRecord('allowed', 'estimated-best')).toBeUndefined()
    } finally { await ctx.fiber.dispose() }
  })

  it('keeps advisory ordering when preference is disabled', async () => {
    const { ctx, intel } = await rankingContext({ calibrationPreferred: false })
    try {
      intel.injectMeasured([measured('measured-best', 100)])
      expect(await intel.rankAutoRoutes('implement code', routes))
        .toEqual([{ provider: 'allowed', model: 'estimated-best' }, { provider: 'allowed', model: 'measured-best' }])
    } finally { await ctx.fiber.dispose() }
  })
})
