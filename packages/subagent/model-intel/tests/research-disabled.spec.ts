import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmProviderInfo, StreamChunk } from '@deepseek-ai/dsh-llm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import ModelIntelService from '../src/index.ts'
import type { ModelIntelEntry } from '../src/index.ts'

class MetadataAdapter extends LlmAdapter {
  constructor(private readonly authConfigured?: boolean) { super() }
  override providerInfo(id: string): LlmProviderInfo {
    return { id, name: id, ...this.authConfigured === undefined ? {} : { authConfigured: this.authConfigured } }
  }
  stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    throw new Error('auto routing must not make model calls')
  }
}

const config = { enabled: true, researchIntervalHours: 1, checkIntervalMinutes: 5, researchRoute: 'example/model' }

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers() })

describe('model intelligence research availability', () => {
  it.each<{
    name: string
    task: string
    entries: Omit<ModelIntelEntry, 'provider'>[]
    winner: string | undefined
  }>([
    {
      name: 'ignores unrelated axes for a coding task', task: 'implement code',
      entries: [
        { model: 'dense', coding: 80, reasoning: 100, agentic: 100, speed: 100 },
        { model: 'specialist', coding: 90 },
      ], winner: 'specialist',
    },
    {
      name: 'uses only the dominant axis of a mixed task', task: 'review implement code',
      entries: [
        { model: 'dense', coding: 80, reasoning: 100, agentic: 100, speed: 100 },
        { model: 'specialist', coding: 90 },
      ], winner: 'specialist',
    },
    {
      name: 'breaks equal task-axis hits in axis order', task: 'review code',
      entries: [{ model: 'coder', coding: 100, reasoning: 20 }, { model: 'reviewer', reasoning: 90 }],
      winner: 'reviewer',
    },
    {
      name: 'does not replace an unknown dominant score with unrelated scores', task: 'review',
      entries: [{ model: 'unknown', coding: 100, agentic: 100, speed: 100 }, { model: 'zero', reasoning: 0 }],
      winner: 'zero',
    },
    {
      name: 'returns no route when all dominant scores are unknown', task: 'review',
      entries: [{ model: 'unknown' }, { model: 'nonmatching', coding: 100 }], winner: undefined,
    },
    {
      name: 'retains datasheet order for equal scores despite denser evidence', task: 'code',
      entries: [{ model: 'first', coding: 80 }, { model: 'dense', coding: 80, reasoning: 100, agentic: 100 }],
      winner: 'first',
    },
    {
      name: 'does not presume an axis for unmatched text', task: 'hello world',
      entries: [{ model: 'partial', coding: 100 }, { model: 'complete', coding: 90, agentic: 90, reasoning: 90, speed: 90 }],
      winner: undefined,
    },
  ])('$name', async ({ task, entries, winner }) => {
    const ctx = new Context()
    try {
      await ctx.plugin(LlmRuntime)
      ctx.get('llm')!.registerAdapter(['approved'], new MetadataAdapter())
      await ctx.plugin(ModelIntelService, config)
      const service = ctx.get('model-intel')!
      const routes = entries.map(entry => ({ ...entry, provider: 'approved' }))
      service.injectDatasheet({ fetchedAt: '', entries: routes })
      expect(await service.resolveAutoRoute(task, routes)).toEqual(
        winner === undefined ? undefined : { provider: 'approved', model: winner },
      )
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('ignores invalid numeric scores when ranking approved routes', async () => {
    const ctx = new Context()
    try {
      await ctx.plugin(LlmRuntime)
      ctx.get('llm')!.registerAdapter(['openai'], new MetadataAdapter())
      await ctx.plugin(ModelIntelService, config)
      const service = ctx.get('model-intel')!
      service.injectDatasheet({ fetchedAt: '', entries: [
        { provider: 'openai', model: 'invalid', coding: 999 },
        { provider: 'openai', model: 'valid', coding: 40 },
      ] })
      expect(await service.resolveAutoRoute('code', [
        { provider: 'openai', model: 'invalid' }, { provider: 'openai', model: 'valid' },
      ])).toEqual({ provider: 'openai', model: 'valid' })
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it.each([true, undefined])('ranks approved adapter routes without claiming auth readiness (%s)', async (authConfigured) => {
    const ctx = new Context()
    try {
      await ctx.plugin(LlmRuntime)
      const llm = ctx.get('llm')!
      llm.registerAdapter(['subscription-route'], new MetadataAdapter(authConfigured))
      llm.registerAdapter(['unconfigured'], new MetadataAdapter(false))
      await ctx.plugin(ModelIntelService, config)
      const service = ctx.get('model-intel')!
      service.injectDatasheet({ fetchedAt: '', entries: [
        { provider: 'unregistered', model: 'best', coding: 100 },
        { provider: 'unconfigured', model: 'best', coding: 99 },
        { provider: 'subscription-route', model: 'not-approved', coding: 98 },
        { provider: 'subscription-route', model: 'approved', coding: 40 },
      ] })
      expect(await service.resolveAutoRoute('implement code', [
        { provider: 'unregistered', model: 'best' },
        { provider: 'unconfigured', model: 'best' },
        { provider: 'subscription-route', model: 'approved' },
      ])).toEqual({ provider: 'subscription-route', model: 'approved' })
      expect(await service.resolveAutoRoute('implement code', [])).toBeUndefined()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('returns no route without LLM metadata and observes adapter registration changes', async () => {
    const ctx = new Context()
    const route = { provider: 'custom-login', model: 'model' }
    try {
      await ctx.plugin(ModelIntelService, config)
      const service = ctx.get('model-intel')!
      service.injectDatasheet({ fetchedAt: '', entries: [{ ...route, coding: 80 }] })
      expect(await service.resolveAutoRoute('code', [route])).toBeUndefined()
      await ctx.plugin(LlmRuntime)
      const llm = ctx.get('llm')!
      expect(await service.resolveAutoRoute('code', [route])).toBeUndefined()
      const dispose = llm.registerAdapter([route.provider], new MetadataAdapter(false))
      expect(await service.resolveAutoRoute('code', [route])).toBeUndefined()
      dispose()
      const disposeConfigured = llm.registerAdapter([route.provider], new MetadataAdapter(true))
      expect(await service.resolveAutoRoute('code', [route])).toEqual(route)
      disposeConfigured()
      expect(await service.resolveAutoRoute('code', [route])).toBeUndefined()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('loads the existing datasheet without scheduling or exposing model research', async () => {
    const home = await mkdtemp(join(tmpdir(), 'model-intel-disabled-'))
    const previousHome = process.env.DSH_HOME
    const ctx = new Context()
    const source = JSON.stringify({ fetchedAt: '2026-01-01T00:00:00Z', entries: [
      { provider: 'example', model: 'model', reasoning: 80 },
    ] })
    try {
      process.env.DSH_HOME = home
      await writeFile(join(home, 'model-intel.json'), source)
      const setIntervalSpy = vi.spyOn(globalThis, 'setInterval')
      await ctx.plugin(ModelIntelService, config)
      expect(setIntervalSpy).not.toHaveBeenCalled()
      setIntervalSpy.mockRestore()
      const service = ctx.get('model-intel')!
      expect(service.getDatasheet().entries).toEqual([{ provider: 'example', model: 'model', reasoning: 80 }])
      expect('researchNow' in service).toBe(false)
      vi.useFakeTimers()
      await vi.advanceTimersByTimeAsync(600_000)
      expect(await readFile(join(home, 'model-intel.json'), 'utf8')).toBe(source)
      await ctx.fiber.dispose()
      expect(ctx.get('model-intel')).toBeUndefined()
    } finally {
      await ctx.fiber.dispose()
      if (previousHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = previousHome
      await rm(home, { recursive: true, force: true })
    }
  })
})
