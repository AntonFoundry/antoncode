/**
 * Measure allowed model routes through the harness `llm` service. One run owns
 * a single provider/model/effort combination and a bounded task list; results
 * are committed only after the run settles. Infrastructure failures are
 * classified separately and never counted as model failures.
 * @module @deepseek-ai/dsh-model-intel/calibration-runner
 */

import { readFile } from 'node:fs/promises'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import type { Context } from '@deepseek-ai/cordis'
import type LlmRuntime from '@deepseek-ai/dsh-llm'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk, ToolSchema } from '@deepseek-ai/dsh-llm'
import type { CalibrationAxis, CalibrationResponse, CalibrationTask, CalibrationTier } from './calibration-tasks.ts'
import { TASK_SET_VERSION, checkTask, selectTasks } from './calibration-tasks.ts'
import { axisScore, calibrationKey, putCalibrationRecord, readCalibrationRecords } from './calibration-store.ts'
import type { CalibrationRecord, CalibrationStoreOptions, MeasuredAxis, MeasuredAxisScore } from './calibration-store.ts'
import { CALIBRATION_AXES } from './calibration-store.ts'

/** A route and optional effort; empty effort means adapter default. */
export interface CalibrationRoute {
  readonly provider: string
  readonly model: string
  readonly effort?: string
}

/** Validated limits for one run. */
export interface CalibrationLimits {
  /** Maximum concurrent requests per provider; NVIDIA allows 2 per key. */
  readonly concurrency: number
  /** Maximum requests in one run. */
  readonly maxRequests: number
  /** Per-task request deadline in milliseconds. */
  readonly timeoutMs: number
  /** Maximum output tokens per request. */
  readonly maxOutputTokens: number
  /** Maximum response text bytes kept per request. */
  readonly maxOutputBytes: number
}

/** Failure classes that do not count against a model. */
export type InfrastructureFailure = 'RATE_LIMIT' | 'QUOTA' | 'AUTH' | 'UNAVAILABLE' | 'TIMEOUT' | 'ABORTED' | 'UNKNOWN'

/** Safety classification of one infrastructure failure. */
export interface FailureClass {
  readonly kind: InfrastructureFailure
  readonly message: string
  readonly retryable: boolean
}

/** One task's measured outcome. */
export interface TaskOutcome {
  readonly taskId: string
  readonly axis: CalibrationAxis
  readonly tier: CalibrationTier
  readonly passed: boolean
  readonly latencyMs: number
  readonly inputTokens: number
  readonly outputTokens: number
  readonly wellFormedToolCalls: boolean
  readonly failure?: FailureClass
}

/** Result of one route/effort run. */
export interface CalibrationRunResult {
  readonly record: CalibrationRecord | undefined
  readonly outcomes: readonly TaskOutcome[]
  readonly requestsUsed: number
  progress: CalibrationProgress
}

/** Resumable progress for one exact route/effort/task set. */
export interface CalibrationProgress {
  readonly version: 1
  readonly taskSetVersion: string
  readonly route: CalibrationRoute
  readonly completed: readonly string[]
  /** Requests consumed by earlier segments, including infrastructure failures. */
  readonly requestsUsed: number
}

/** Options for one calibration run. */
export interface CalibrationRunOptions {
  readonly route: CalibrationRoute
  readonly axes?: readonly CalibrationAxis[]
  readonly tiers?: readonly CalibrationTier[]
  readonly limits: CalibrationLimits
  readonly store: CalibrationStoreOptions
  readonly signal?: AbortSignal
  /** Task set override for tests; production always uses the packaged set. */
  readonly tasks?: readonly CalibrationTask[]
  /** Substitute for `llm.stream`, for tests and inspected live runs. */
  readonly dispatch?: (options: GenerateOptions) => AsyncIterable<StreamChunk>
  /** Skip reading and writing resumable progress. */
  readonly ignoreProgress?: boolean
  /** Override the progress file path, for isolated test runs. */
  readonly progressPathOverride?: string
}

/**
 * Resolve the progress file for one route. Progress lives beside the measured
 * records in the harness home.
 * @param route - exact route.
 * @returns the progress file name.
 */
export function progressFileName(route: CalibrationRoute): string {
  const suffix = route.effort === undefined || route.effort.length === 0 ? 'default' : route.effort.replace(/[^a-z0-9_-]/gi, '_')
  return `model-intel-calibration-progress-${route.provider}-${route.model}-${suffix}.json`
}

/**
 * Read resumable progress; invalid or stale documents yield empty progress.
 * @param route - exact route.
 * @param overriddenPath - test path override.
 * @returns detached progress.
 */
export async function readProgress(route: CalibrationRoute, overriddenPath?: string): Promise<CalibrationProgress> {
  const empty: CalibrationProgress = { version: 1, taskSetVersion: TASK_SET_VERSION, route, completed: [], requestsUsed: 0 }
  try {
    const parsed: unknown = JSON.parse(await readFile(overriddenPath ?? dshHomePath(progressFileName(route)), 'utf8'))
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return empty
    const candidate = parsed as Record<string, unknown>
    const savedRoute = candidate.route
    if (candidate.version !== 1 || candidate.taskSetVersion !== TASK_SET_VERSION
      || savedRoute === null || typeof savedRoute !== 'object' || Array.isArray(savedRoute)
      || (savedRoute as Record<string, unknown>).provider !== route.provider
      || (savedRoute as Record<string, unknown>).model !== route.model
      || ((savedRoute as Record<string, unknown>).effort ?? '') !== (route.effort ?? '')
      || !Array.isArray(candidate.completed) || !candidate.completed.every(id => typeof id === 'string')
      || typeof candidate.requestsUsed !== 'number' || !Number.isSafeInteger(candidate.requestsUsed)
      || candidate.requestsUsed < 0) return empty
    const requestsUsed = candidate.requestsUsed
    return { version: 1, taskSetVersion: TASK_SET_VERSION, route, completed: candidate.completed, requestsUsed }
  } catch {
    return empty
  }
}

/**
 * Commit progress atomically beside the measured records.
 * @param progress - complete next progress state.
 * @param overriddenPath - test path override.
 * @returns after the write commits.
 */
export async function writeProgress(progress: CalibrationProgress, overriddenPath?: string): Promise<void> {
  const { writeFileAtomic } = await import('@deepseek-ai/dsh-atomic-write')
  await writeFileAtomic(overriddenPath ?? dshHomePath(progressFileName(progress.route)), `${JSON.stringify(progress, null, 2)}\n`, {
    mode: 0o600, dirMode: 0o700,
  })
}

/**
 * Classify a thrown value into a stable infrastructure failure class.
 * @param error - thrown value from a calibration run.
 * @returns failure class derived from the error code and message.
 */
export function classifyFailure(error: unknown): FailureClass {
  const code = typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
    ? error.code : ''
  const message = error instanceof Error ? error.message : String(error)
  const normalized = `${code} ${message}`.toLowerCase()
  if (code === 'RATE_LIMIT' || /\brate[-_ ]?limit\b/.test(normalized) || /\b429\b/.test(normalized)) {
    return { kind: 'RATE_LIMIT', message, retryable: true }
  }
  if (code === 'QUOTA' || code === 'ACCOUNT_QUOTA' || /\b(?:quota|credit|balance)\b/.test(normalized)) {
    return { kind: 'QUOTA', message, retryable: false }
  }
  if (code === 'AUTH' || code === 'INVALID_CREDENTIAL' || code === 'MISSING_CREDENTIAL'
    || /\b(?:auth|credential|unauthorized|forbidden)\b/.test(normalized) || /\b401\b|\b403\b/.test(normalized)) {
    return { kind: 'AUTH', message, retryable: false }
  }
  if (code === 'ABORT_ERR' || code === 'ABORTED') return { kind: 'ABORTED', message, retryable: false }
  if (error instanceof Error && error.name === 'TimeoutError') return { kind: 'TIMEOUT', message, retryable: true }
  if (code === 'NO_ADAPTER' || code === 'MODEL_UNAVAILABLE' || code === 'UNAVAILABLE') {
    return { kind: 'UNAVAILABLE', message, retryable: false }
  }
  return { kind: 'UNKNOWN', message, retryable: false }
}

/**
 * Check whether raw tool-call arguments are well-formed JSON objects.
 * @param calls - tool calls assembled from the response stream.
 * @returns whether every call's arguments parse as a JSON object.
 */
export function wellFormedToolCalls(calls: readonly { arguments: string }[]): boolean {
  return calls.every((call) => {
    try {
      const parsed: unknown = JSON.parse(call.arguments)
      return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
    } catch {
      return false
    }
  })
}

/**
 * Convert stub tool schemas to the LLM tool vocabulary.
 * @param task - the task whose stub tools apply.
 * @returns ordered tool schemas.
 */
function toolSchemas(task: CalibrationTask): ToolSchema[] {
  return task.tools.map(tool => ({ name: tool.name, description: tool.description, parameters: tool.parameters }))
}

/**
 * Dispatch one task request and assemble its response. Usage and finish come
 * from terminal stream chunks; text and tool calls come from block ends.
 * @param ctx - Context carrying the `llm` service.
 * @param task - the task to run.
 * @param route - exact route/effort.
 * @param limits - validated run limits.
 * @param options - optional dispatch override.
 * @returns assembled response and token totals.
 */
async function dispatchTask(
  ctx: Context, task: CalibrationTask, route: CalibrationRoute, limits: CalibrationLimits, options: CalibrationRunOptions,
): Promise<{ response: CalibrationResponse; inputTokens: number; outputTokens: number }> {
  const llm: LlmRuntime | undefined = ctx.get('llm')
  if (llm === undefined && options.dispatch === undefined) throw new Error('calibration requires the llm service')
  const request: GenerateOptions = {
    provider: route.provider,
    model: route.model,
    messages: [{ role: 'user', content: [{ type: 'text', text: task.prompt }] }],
    system: 'Complete this calibration task exactly as instructed, then stop.',
    maxTokens: limits.maxOutputTokens,
  }
  if (route.effort !== undefined && route.effort.length > 0) request.reasoningEffort = ReasoningEffortId(route.effort)
  if (task.tools.length > 0) request.tools = toolSchemas(task)
  if (options.signal !== undefined) request.signal = options.signal
  const stream = options.dispatch === undefined ? llm?.stream(request) : options.dispatch(request)
  if (stream === undefined) throw new Error('calibration requires the llm service')
  let text = ''
  const toolCalls: { name: string; arguments: string }[] = []
  let inputTokens = 0
  let outputTokens = 0
  for await (const chunk of stream) {
    if (chunk.type === 'block-end' && chunk.block.type === 'text') {
      text += chunk.block.text
      if (Buffer.byteLength(text) > limits.maxOutputBytes) throw new Error('calibration response exceeds maxOutputBytes')
    } else if (chunk.type === 'block-end' && chunk.block.type === 'tool-call') {
      toolCalls.push({ name: chunk.block.name, arguments: chunk.block.arguments })
    } else if (chunk.type === 'usage') {
      inputTokens = chunk.usage.inputTokens
      outputTokens = chunk.usage.outputTokens
    } else if (chunk.type === 'finish' && chunk.reason.kind === 'error') {
      throw new Error(`calibration request failed: ${chunk.reason.failure.message}`)
    }
  }
  return { response: { text, toolCalls }, inputTokens, outputTokens }
}

/**
 * Calculate the midpoint of a list of finite numbers.
 * @param values - measurements to summarize.
 * @returns the median, or zero for an empty list.
 */
export function median(values: readonly number[]): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const middle = Math.floor(sorted.length / 2)
  const upper = sorted[middle]
  const lower = sorted[middle - 1]
  if (upper === undefined) return 0
  return sorted.length % 2 === 1 || lower === undefined ? upper : (lower + upper) / 2
}

/**
 * Run one bounded calibration segment and commit its measured record. Requests
 * are issued in task order with a per-provider concurrency cap. Infrastructure
 * failures are recorded but never scored as model failures.
 * @param ctx - Context carrying the `llm` service.
 * @param options - route, filters, limits, store options, and optional resume state.
 * @returns the committed record when any task was scored, plus per-task outcomes.
 */
export async function runCalibration(ctx: Context, options: CalibrationRunOptions): Promise<CalibrationRunResult> {
  const limits = options.limits
  if (!Number.isSafeInteger(limits.concurrency) || limits.concurrency < 1) throw new Error('calibration concurrency must be a positive integer')
  if (!Number.isSafeInteger(limits.maxRequests) || limits.maxRequests < 1) throw new Error('calibration maxRequests must be a positive integer')
  if (options.route.provider.trim() === '' || options.route.model.trim() === '') throw new Error('calibration requires an exact provider and model')
  const tasks = options.tasks ?? selectTasks(options.axes, options.tiers)
  const progress = options.ignoreProgress === true
    ? { version: 1 as const, taskSetVersion: TASK_SET_VERSION, route: options.route, completed: [], requestsUsed: 0 }
    : await readProgress(options.route, options.progressPathOverride)
  const completed = new Set(progress.completed)
  const remaining = tasks.filter(task => !completed.has(task.id)).slice(0, limits.maxRequests)
  const outcomes: TaskOutcome[] = []
  let requestsUsed = 0
  let next = 0
  const worker = async (): Promise<void> => {
    for (;;) {
      options.signal?.throwIfAborted()
      ctx.fiber.assertActive()
      const index = next
      next += 1
      if (index >= remaining.length) return
      const task = remaining[index]
      if (task === undefined) return
      const started = Date.now()
      requestsUsed += 1
      try {
        const result = await withTimeout(() => dispatchTask(ctx, task, options.route, limits, options), limits.timeoutMs)
        const passed = checkTask(task, result.response)
        outcomes.push({
          taskId: task.id, axis: task.axis, tier: task.tier, passed,
          latencyMs: Date.now() - started,
          inputTokens: result.inputTokens, outputTokens: result.outputTokens,
          wellFormedToolCalls: wellFormedToolCalls(result.response.toolCalls),
        })
      } catch (error: unknown) {
        const failure = classifyFailure(error)
        if (failure.kind === 'ABORTED') throw error
        outcomes.push({
          taskId: task.id, axis: task.axis, tier: task.tier, passed: false,
          latencyMs: Date.now() - started, inputTokens: 0, outputTokens: 0,
          wellFormedToolCalls: false, failure,
        })
      }
    }
  }
  const workerCount = Math.min(limits.concurrency, remaining.length)
  await Promise.all(Array.from({ length: workerCount }, () => worker()))
  const nextProgress: CalibrationProgress = {
    version: 1, taskSetVersion: TASK_SET_VERSION, route: options.route,
    completed: [...completed, ...outcomes.map(outcome => outcome.taskId)],
    requestsUsed: progress.requestsUsed + requestsUsed,
  }
  if (options.ignoreProgress !== true) await writeProgress(nextProgress, options.progressPathOverride)
  const scored = outcomes.filter(outcome => outcome.failure === undefined)
  let record: CalibrationRecord | undefined
  if (scored.length > 0) {
    const axes: Partial<Record<MeasuredAxis, MeasuredAxisScore>> = {}
    for (const axis of CALIBRATION_AXES) {
      const relevant = scored.filter(outcome => outcome.axis === axis)
      if (relevant.length > 0) axes[axis] = axisScore(relevant.filter(outcome => outcome.passed).length, relevant.length)
    }
    const prior = (await readCalibrationRecords(options.store))
      .find(candidate => calibrationKey(candidate, candidate.taskSetVersion) === calibrationKey({ ...options.route, effort: options.route.effort ?? '' }, TASK_SET_VERSION))
    const combined: Array<readonly [MeasuredAxis, MeasuredAxisScore]> = []
    for (const axis of CALIBRATION_AXES) {
      const before = prior?.axes[axis]
      const now = axes[axis]
      if (before === undefined && now === undefined) continue
      if (before === undefined) {
        if (now === undefined) continue
        combined.push([axis, now])
      } else if (now === undefined) {
        combined.push([axis, before])
      } else {
        combined.push([axis, axisScore(before.passed + now.passed, before.samples + now.samples)])
      }
    }
    const combinedAxes: Partial<Record<MeasuredAxis, MeasuredAxisScore>> = {}
    for (const [axis, score] of combined) combinedAxes[axis] = score
    record = {
      version: 1,
      provider: options.route.provider,
      model: options.route.model,
      effort: options.route.effort ?? '',
      taskSetVersion: TASK_SET_VERSION,
      measuredAt: new Date().toISOString(),
      axes: combinedAxes,
      medianLatencyMs: median(scored.map(outcome => outcome.latencyMs)),
      tokens: scored.reduce((total, outcome) => total + outcome.inputTokens + outcome.outputTokens, 0),
      infrastructureFailures: (prior?.infrastructureFailures ?? 0) + (outcomes.length - scored.length),
    }
    await putCalibrationRecord(record, options.store)
  }
  return { record, outcomes, requestsUsed, progress: nextProgress }
}

/**
 * Run one request under a deadline without leaking its timer.
 * @param work - operation to bound.
 * @param timeoutMs - positive deadline in milliseconds.
 * @returns the operation result.
 */
async function withTimeout<T>(work: () => Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      work(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          const error = new Error('calibration request timed out')
          error.name = 'TimeoutError'
          reject(error)
        }, timeoutMs)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}
