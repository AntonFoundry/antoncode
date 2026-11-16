import { mkdtemp, open, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { describe, expect, it, vi } from 'vitest'
import ModelIntelService from '../src/index.ts'

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return { ...actual, open: vi.fn(actual.open) }
})

class Adapter extends LlmAdapter {
  override providerInfo(id: string) { return { id, name: id } }
  stream(_options: GenerateOptions): AsyncIterable<StreamChunk> { throw new Error('not used') }
}

const NOW = Date.parse('2026-01-10T00:00:00Z')
const date = (hours: number) => new Date(NOW - hours * 3_600_000).toISOString()
const sidecar = () => ({
  version: 1, fetchedAt: date(0), sessionId: 'research-session',
  researchRoute: { provider: 'alpha', model: 'researcher' },
  sources: [{ url: 'https://example.com/models', fetchedAt: date(2) }],
  entries: [
    { provider: 'alpha', model: 'manual', coding: 99, sources: ['https://example.com/models'] },
    { provider: 'alpha', model: 'researched', coding: 80, sources: ['https://example.com/models'] },
  ],
})

async function withService(
  manual: unknown, research: unknown, run: (service: ModelIntelService, home: string) => Promise<void>, maxBytes = 100_000,
) {
  const home = await mkdtemp(join(tmpdir(), 'model-sidecar-'))
  const previousHome = process.env.DSH_HOME
  const ctx = new Context()
  try {
    process.env.DSH_HOME = home
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
    if (manual !== undefined) await writeFile(join(home, 'model-intel.json'), JSON.stringify(manual))
    if (research !== undefined) await writeFile(join(home, 'model-intel-research.json'), JSON.stringify(research))
    await ctx.plugin(LlmRuntime)
    ctx.llm.registerAdapter(['alpha'], new Adapter())
    await ctx.plugin(ModelIntelService, {
      enabled: true, researchMaxSourceAgeHours: 24, researchMaxSidecarBytes: maxBytes,
    })
    await run(ctx.get('model-intel')!, home)
  } finally {
    await ctx.fiber.dispose()
    vi.useRealTimers()
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    await rm(home, { recursive: true, force: true })
  }
}

const manual = { fetchedAt: date(12), entries: [{ provider: 'alpha', model: 'manual', coding: 25 }] }
const approved = [{ provider: 'alpha', model: 'manual' }, { provider: 'alpha', model: 'researched' }]

describe('model intelligence research sidecar', () => {
  it('merges fresh routes without replacing manual data or overstating its age', async () => {
    await withService(manual, sidecar(), async (service) => {
      expect(service.getDatasheet()).toEqual({ fetchedAt: date(12), entries: [
        manual.entries[0], sidecar().entries[1],
      ] })
      expect(await service.resolveAutoRoute('code', approved)).toEqual(approved[1])
      expect(await service.resolveAutoRoute('code', [approved[0]!])).toEqual(approved[0])
    })
  })

  it('uses oldest cited source when manual data is absent', async () => {
    await withService(undefined, sidecar(), async (service) => {
      expect(service.getDatasheet().fetchedAt).toBe(date(2))
      expect(service.getDatasheet().entries).toHaveLength(2)
    })
  })

  it('keeps manual fields and its older date when a duplicate research route has a missing axis', async () => {
    const candidate = sidecar()
    candidate.entries[0] = { provider: 'alpha', model: 'manual', coding: 99, sources: ['https://example.com/models'] }
    await withService({ fetchedAt: date(20), entries: [{ provider: 'alpha', model: 'manual', reasoning: 75 }] }, candidate, async (service) => {
      expect(service.getDatasheet().fetchedAt).toBe(date(20))
      expect(service.getDatasheet().entries[0]).toEqual({ provider: 'alpha', model: 'manual', reasoning: 75 })
      expect(await service.resolveAutoRoute('code', [approved[0]!])).toBeUndefined()
      expect(await service.resolveAutoRoute('design', [approved[0]!])).toEqual(approved[0])
    })
  })

  it('does not rank routes lacking a score for the task axis', async () => {
    const candidate = sidecar()
    candidate.entries = [{ provider: 'alpha', model: 'unknown', coding: 70, sources: ['https://example.com/models'] }]
    await withService(undefined, candidate, async (service) => {
      expect(await service.resolveAutoRoute('architecture design', [{ provider: 'alpha', model: 'unknown' }])).toBeUndefined()
      expect(await service.resolveAutoRoute('code', [{ provider: 'alpha', model: 'unknown' }]))
        .toEqual({ provider: 'alpha', model: 'unknown' })
    })
  })

  it('rechecks freshness at read time without removing manual routes', async () => {
    await withService(manual, sidecar(), async (service) => {
      vi.setSystemTime(NOW + 23 * 3_600_000)
      expect(service.getDatasheet()).toEqual(manual)
      expect(await service.resolveAutoRoute('code', approved)).toEqual(approved[0])
    })
  })

  it('keeps the timestamp unknown when manual freshness is unknown', async () => {
    await withService({ ...manual, fetchedAt: '' }, sidecar(), async (service) => {
      expect(service.getDatasheet().fetchedAt).toBe('')
    })
  })

  it.each([
    ['stale source', { ...sidecar(), sources: [{ url: 'https://example.com/models', fetchedAt: date(25) }] }],
    ['future generation', { ...sidecar(), fetchedAt: date(-1) }],
    ['source after generation', { ...sidecar(), fetchedAt: date(3) }],
    ['unsupported version', { ...sidecar(), version: 2 }],
    ['unknown citation', { ...sidecar(), entries: [{ provider: 'alpha', model: 'other', coding: 30, sources: ['https://other.com/'] }] }],
    ['invalid score', { ...sidecar(), entries: [{ ...sidecar().entries[1], coding: 101 }] }],
    ['duplicate route', { ...sidecar(), entries: [sidecar().entries[1], sidecar().entries[1]] }],
    ['secret URL query', { ...sidecar(), sources: [{ url: 'https://example.com/?key=secret', fetchedAt: date(2) }] }],
    ['unknown field', { ...sidecar(), extra: true }],
  ])('rejects %s without changing the manual sheet', async (_name, candidate) => {
    await withService(manual, candidate, async (service) => {
      expect(service.getDatasheet()).toEqual(manual)
      expect(await service.resolveAutoRoute('code', approved)).toEqual(approved[0])
    })
  })

  it('rejects an oversized sidecar before parsing', async () => {
    await withService(manual, sidecar(), async (service) => {
      expect(service.getDatasheet()).toEqual(manual)
      await expect(service.refreshResearchSidecar()).rejects.toThrow('byte limit')
    }, 40)
  })

  it('loads a newly committed sidecar and preserves prior data when later reload fails', async () => {
    await withService(manual, undefined, async (service, home) => {
      await expect(service.refreshResearchSidecar()).rejects.toThrow()
      expect(service.getDatasheet()).toEqual(manual)
      await writeFile(join(home, 'model-intel-research.json'), JSON.stringify(sidecar()))
      await service.refreshResearchSidecar()
      expect(typeof service.identity).toBe('symbol')
      expect(service.researchReadLimits()).toEqual({ maxBytes: 100_000, maxSources: 32, maxEntries: 128, maxSourceAgeHours: 24 })
      const before = service.getDatasheet()
      expect(before.entries).toHaveLength(2)
      await writeFile(join(home, 'model-intel-research.json'), '{invalid')
      await expect(service.refreshResearchSidecar()).rejects.toThrow()
      expect(service.getDatasheet()).toEqual(before)
    })
  })

  it.each(['valid', 'invalid'] as const)('does not publish a superseded reload when a newer reload is %s', async (newer) => {
    await withService(manual, sidecar(), async (service, home) => {
      const old = service.getDatasheet()
      const entered = Promise.withResolvers<undefined>()
      const release = Promise.withResolvers<undefined>()
      const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
      const mockedOpen = vi.mocked(open)
      mockedOpen.mockImplementationOnce(async (...args) => {
        const handle = await actual.open(...args)
        entered.resolve(undefined)
        await release.promise
        return handle
      })
      const pending = service.refreshResearchSidecar()
      const oldResult = expect(pending).rejects.toThrow('superseded')
      try {
        await entered.promise
        const path = join(home, 'model-intel-research.json')
        const replacement = sidecar()
        replacement.entries[1] = { ...replacement.entries[1]!, coding: 34 }
        const nextPath = join(home, 'next-sidecar.json')
        await writeFile(nextPath, newer === 'valid' ? JSON.stringify(replacement) : '{invalid')
        await rename(nextPath, path)
        if (newer === 'valid') await service.refreshResearchSidecar()
        else await expect(service.refreshResearchSidecar()).rejects.toThrow()
      } finally {
        release.resolve(undefined)
      }
      await oldResult
      if (newer === 'valid') expect(service.getDatasheet().entries[1]?.coding).toBe(34)
      else expect(service.getDatasheet()).toEqual(old)
      mockedOpen.mockReset()
      mockedOpen.mockImplementation(actual.open)
    })
  })

  it('rejects source and route count limits before candidate publication', async () => {
    await withService(manual, undefined, async (service, home) => {
      const candidate = sidecar()
      candidate.entries = Array.from({ length: 129 }, (_, index) => ({
        provider: 'alpha', model: `model-${index}`, coding: 80, sources: ['https://example.com/models'],
      }))
      await writeFile(join(home, 'model-intel-research.json'), JSON.stringify(candidate))
      await expect(service.refreshResearchSidecar()).rejects.toThrow('item count')
      expect(service.getDatasheet()).toEqual(manual)
    })
  })
})
