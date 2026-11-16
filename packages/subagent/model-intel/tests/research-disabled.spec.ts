import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { CredentialProvider } from '@deepseek-ai/dsh-credentials'
import type { CredentialInfo, CredentialKey, CredentialRecord, CredentialRecordInfo, CredentialRef, ResolvedCredential } from '@deepseek-ai/dsh-credentials'
import { afterEach, describe, expect, it, vi } from 'vitest'
import ModelIntelService from '../src/index.ts'

class TestCredentials extends CredentialProvider {
  override resolve(_ref: CredentialRef): Promise<ResolvedCredential> { return Promise.resolve({ value: 'test', source: 'memory' }) }
  override describe(_ref: CredentialRef): Promise<CredentialInfo> { throw new Error('not used') }
  override set(_ref: CredentialRef, _value: string): Promise<void> { throw new Error('not used') }
  override unset(_ref: CredentialRef): Promise<void> { throw new Error('not used') }
  override readRecord(_key: CredentialKey): Promise<CredentialRecord | undefined> { throw new Error('not used') }
  override describeRecord(_key: CredentialKey): Promise<CredentialRecordInfo> { throw new Error('not used') }
  override listRecords(): Promise<[]> { throw new Error('not used') }
  override modifyRecord(_key: CredentialKey, _mutate: (current: CredentialRecord | undefined) => Promise<CredentialRecord | undefined>): Promise<CredentialRecord | undefined> { throw new Error('not used') }
  override deleteRecord(_key: CredentialKey): Promise<void> { throw new Error('not used') }
}

const config = { enabled: true, researchIntervalHours: 1, checkIntervalMinutes: 5, researchRoute: 'example/model' }

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers() })

describe('model intelligence research availability', () => {
  it('ignores invalid numeric scores when ranking approved routes', async () => {
    const ctx = new Context()
    try {
      await ctx.plugin(TestCredentials)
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
