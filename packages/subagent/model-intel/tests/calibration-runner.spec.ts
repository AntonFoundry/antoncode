import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { classifyFailure, median, runCalibration } from '../src/calibration-runner.ts'
import { CALIBRATION_TASKS } from '../src/calibration-tasks.ts'

let directory: string

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'dsh-calibration-runner-'))
})

afterEach(async () => {
  await rm(directory, { recursive: true, force: true })
})

/** Fake stream that returns a text block and usage for every request. */
function fakeStream(text: string): AsyncIterable<StreamChunk> {
  return (async function* () {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })()
}

/** Build a dispatch override driven by the request's user prompt. */
function dispatcher(handler: (prompt: string, call: GenerateOptions) => AsyncIterable<StreamChunk>) {
  return (call: GenerateOptions): AsyncIterable<StreamChunk> => {
    const message = call.messages[0]
    const first = message?.content[0]
    const prompt = first !== undefined && first.type === 'text' ? first.text : ''
    return handler(prompt, call)
  }
}

/** Create a bare Context with the llm service mounted. */
async function context(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  return ctx
}

describe('calibration runner', () => {
  it('classifies infrastructure failures without treating them as model failures', () => {
    expect(classifyFailure(Object.assign(new Error('slow down'), { code: 'RATE_LIMIT' })).kind).toBe('RATE_LIMIT')
    expect(classifyFailure(new Error('HTTP 429 rate limit reached')).kind).toBe('RATE_LIMIT')
    expect(classifyFailure(Object.assign(new Error('out of credits'), { code: 'QUOTA' })).kind).toBe('QUOTA')
    expect(classifyFailure(new Error('invalid credential')).kind).toBe('AUTH')
    expect(classifyFailure(Object.assign(new Error('service unavailable'), { code: 'UNAVAILABLE' })).kind).toBe('UNAVAILABLE')
    expect(median([3, 1, 2])).toBe(2)
    expect(median([])).toBe(0)
  })

  it('runs tasks through the fake llm adapter and records measurable scores', async () => {
    const ctx = await context()
    const tasks = CALIBRATION_TASKS.filter(task => task.id === 'reasoning-arithmetic' || task.id === 'instruction-json-only')
    const result = await runCalibration(ctx, {
      route: { provider: 'fake', model: 'model' },
      tasks,
      limits: { concurrency: 2, maxRequests: 10, timeoutMs: 5000, maxOutputTokens: 100, maxOutputBytes: 1000 },
      store: { maxAgeHours: 14, filePath: join(directory, 'records.json') },
      progressPathOverride: join(directory, 'progress-default.json'),
      dispatch: dispatcher(prompt => fakeStream(prompt.includes('47 * 13') ? '611' : '{"ok":true}')),
    })
    expect(result.record?.axes.reasoning?.passRate).toBe(1)
    expect(result.record?.axes.instruction?.passRate).toBe(1)
    expect(result.record?.tokens).toBe(30)
    expect(result.outcomes.every(outcome => outcome.failure === undefined)).toBe(true)
  })

  it('respects maxRequests and resumes after a rate-limited run', async () => {
    const ctx = await context()
    const tasks = CALIBRATION_TASKS.filter(task => task.axis === 'reasoning')
    const options = {
      route: { provider: 'fake', model: 'rate-limited' },
      tasks,
      limits: { concurrency: 1, maxRequests: 2, timeoutMs: 5000, maxOutputTokens: 100, maxOutputBytes: 1000 },
      store: { maxAgeHours: 14, filePath: join(directory, 'records.json') },
      progressPathOverride: join(directory, 'progress.json'),
    }
    const first = await runCalibration(ctx, {
      ...options, dispatch: dispatcher(() => { throw Object.assign(new Error('too many requests'), { code: 'RATE_LIMIT' }) }),
    })
    expect(first.requestsUsed).toBe(2)
    expect(first.record).toBeUndefined()
    expect(first.outcomes.every(outcome => outcome.failure?.kind === 'RATE_LIMIT')).toBe(true)

    const second = await runCalibration(ctx, {
      ...options, limits: { ...options.limits, maxRequests: 10 },
      dispatch: dispatcher(prompt => fakeStream(
        prompt.includes('47 * 13') ? '611' : prompt.includes('divisible by 4') ? 'no' : prompt.includes('mean') ? '8' : '4/5',
      )),
    })
    expect(second.progress.completed).toHaveLength(CALIBRATION_TASKS.filter(task => task.axis === 'reasoning').length)
    expect(second.record?.axes.reasoning?.passRate).toBe(1)
    expect(second.record?.infrastructureFailures).toBe(0)
  })

  it('skips completed tasks on a resumed run and keeps concurrency bounded', async () => {
    const ctx = await context()
    let inFlight = 0
    let peak = 0
    const tasks = CALIBRATION_TASKS.filter(task => task.axis === 'reasoning')
    const options = {
      route: { provider: 'fake', model: 'concurrent' },
      tasks,
      limits: { concurrency: 2, maxRequests: 5, timeoutMs: 5000, maxOutputTokens: 100, maxOutputBytes: 1000 },
      store: { maxAgeHours: 14, filePath: join(directory, 'records.json') },
      progressPathOverride: join(directory, 'progress.json'),
      dispatch: dispatcher(prompt => (async function* () {
        inFlight += 1
        peak = Math.max(peak, inFlight)
        try {
          await new Promise(resolve => setTimeout(resolve, 5))
          yield* fakeStream(prompt.includes('47 * 13') ? '611' : prompt.includes('divisible by 4') ? 'no' : prompt.includes('mean') ? '8' : '4/5')
        } finally {
          inFlight -= 1
        }
      })()),
    }
    const first = await runCalibration(ctx, options)
    expect(first.requestsUsed).toBe(5)
    expect(peak).toBeLessThanOrEqual(2)
    const second = await runCalibration(ctx, { ...options, dispatch: dispatcher(() => { throw new Error('should not dispatch') }) })
    console.log('PROGRESS', JSON.stringify(first.progress), JSON.stringify(second.progress))
    expect(second.requestsUsed).toBe(0)
    expect(second.record).toBeUndefined()
  })
})
