import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmProviderInfo, StreamChunk } from '@deepseek-ai/dsh-llm'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as CalibrationTool from '../src/calibration-tool.ts'
import { readCalibrationRecords } from '../src/calibration-store.ts'

let directory: string

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'dsh-calibration-tool-'))
  vi.stubEnv('DSH_HOME', directory)
})

afterEach(async () => {
  vi.unstubAllEnvs()
  await rm(directory, { recursive: true, force: true })
})

/** Adapter that streams a fixed answer or throws a rate-limit failure. */
class FakeAdapter extends LlmAdapter {
  constructor(private readonly failing = false) { super() }
  override providerInfo(id: string): LlmProviderInfo { return { id, name: id } }
  stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    if (this.failing) throw Object.assign(new Error('provider rate limit reached'), { code: 'RATE_LIMIT' })
    return (async function* () {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: '611' } }
      yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })()
  }
}

/** Mount the calibration tool with isolated store and progress paths. */
async function mount(failing = false) {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  ctx.llm.registerAdapter(['fake'], new FakeAdapter(failing))
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  const plugin = await ctx.plugin(CalibrationTool, {
    enabled: true, concurrency: 2, maxRequests: 10, timeoutMs: 5000,
    maxOutputTokens: 100, maxOutputBytes: 1000, maxAgeHours: 14,
  })
  return { ctx, plugin }
}

/** Execute the registered tool with explicit routes. */
function call(ctx: Context, args: unknown) {
  return executeToolFixture(ctx, {
    callId: ToolCallId('calibration-call'), name: 'calibrate_models',
    arguments: args,
    signal: new AbortController().signal,
  })
}

describe('calibrate_models tool plugin', () => {
  it('is opt-in, registers on mount, and removes its tool on unload', async () => {
    const disabled = new Context()
    await disabled.plugin(LlmRuntime)
    await disabled.plugin(SystemPrompt)
    await disabled.plugin(ToolRuntime)
    await disabled.plugin(CalibrationTool, {
      enabled: false, concurrency: 2, maxRequests: 10, timeoutMs: 5000,
      maxOutputTokens: 100, maxOutputBytes: 1000, maxAgeHours: 14,
    })
    expect(disabled.tools.get('calibrate_models')).toBeUndefined()
    await disabled.fiber.dispose()

    const { ctx, plugin } = await mount()
    expect(ctx.tools.get('calibrate_models')).toBeDefined()
    await plugin.dispose()
    expect(ctx.tools.get('calibrate_models')).toBeUndefined()
    await ctx.fiber.dispose()
  })

  it('measures a route and persists a fresh record', async () => {
    const { ctx } = await mount()
    const result = await call(ctx, {
      routes: [{ provider: 'fake', model: 'fast' }],
      axes: ['reasoning'],
      maxRequests: 1,
    })
    expect(result.isError).toBe(false)
    const text = JSON.stringify(result.content)
    expect(text).toContain('Measured:')
    expect(text).toContain('fake/fast')
    const records = await readCalibrationRecords({ maxAgeHours: 14, filePath: join(directory, 'model-intel-calibration.json') })
    expect(records).toHaveLength(1)
    expect(records[0]?.axes.reasoning?.passRate).toBe(1)
    await ctx.fiber.dispose()
  })

  it('reports rate limits as infrastructure failures without scoring them', async () => {
    const { ctx } = await mount(true)
    const result = await call(ctx, {
      routes: [{ provider: 'fake', model: 'rate-limited' }],
      axes: ['reasoning'],
      maxRequests: 1,
    })
    expect(result.isError).toBe(false)
    const text = JSON.stringify(result.content)
    expect(text).toContain('RATE_LIMIT')
    expect(text).toContain('no scored tasks')
    expect(await readCalibrationRecords({ maxAgeHours: 14, filePath: join(directory, 'model-intel-calibration.json') })).toEqual([])
    await ctx.fiber.dispose()
  })
})
