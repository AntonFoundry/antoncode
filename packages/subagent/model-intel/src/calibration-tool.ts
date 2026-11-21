/** Model-facing calibration runner and measured-score reader. @module */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import type { CalibrationAxis, CalibrationTier } from './calibration-tasks.ts'
import { CALIBRATION_AXES } from './calibration-store.ts'
import type { CalibrationRecord, CalibrationStoreOptions } from './calibration-store.ts'
import { runCalibration } from './calibration-runner.ts'
import type { CalibrationRoute } from './calibration-runner.ts'

export const name = 'model-calibration'
export const inject = ['llm', 'tools']

/** Explicit deployment limits; no route or budget is inferred from model names. */
export interface Config {
  enabled: boolean
  /** Per-provider concurrency; NVIDIA allows 2 requests at a time per key. */
  concurrency: number
  /** Maximum requests in one invocation. */
  maxRequests: number
  timeoutMs: number
  maxOutputTokens: number
  maxOutputBytes: number
  maxAgeHours: number
}

/** No spend is authorized until this plugin is mounted with enabled: true. */
export const Config: z<Config> = z.object({
  enabled: z.boolean().default(false),
  concurrency: z.number().step(1).min(1).max(64),
  maxRequests: z.number().step(1).min(1).max(10_000),
  timeoutMs: z.number().step(1).min(1).max(600_000),
  maxOutputTokens: z.number().step(1).min(1).max(1_000_000),
  maxOutputBytes: z.number().step(1).min(1).max(10_000_000),
  maxAgeHours: z.number().step(1).min(1).max(8760),
})

/** Optional explicit file override used by host tests. */
export interface CalibrationToolOptions {
  readonly store?: Partial<CalibrationStoreOptions>
  readonly progressPathOverride?: string
}

/** Render one measured axis for model-visible output. */
function formatMeasured(record: CalibrationRecord): string {
  const axes = CALIBRATION_AXES.flatMap((axis) => {
    const score = record.axes[axis]
    if (score === undefined) return []
    return [`${axis} ${(score.passRate * 100).toFixed(0)}% (±${((score.interval[1] - score.interval[0]) / 2 * 100).toFixed(0)}pp, n=${score.samples})`]
  })
  return `Measured: ${axes.join(', ') || 'no scores'} (${record.measuredAt.slice(0, 10)}; ${record.taskSetVersion})`
}

/**
 * Register the calibration runner tool. Each invocation owns one run with a
 * bounded request budget and an owned temporary progress file, so concurrent
 * calls cannot share mutable single-flight state.
 * @param ctx - Context carrying the llm service and tool registry.
 * @param config - validated deployment limits.
 */
export function apply(ctx: Context, config: Config): void {
  if (!config.enabled) return
  const store = (): CalibrationStoreOptions => ({ maxAgeHours: config.maxAgeHours })
  const active = new Set<string>()
  ctx.effect(() => () => { active.clear() }, 'model-calibration.active')
  ctx.tools.register(defineTool({
    name: 'calibrate_models',
    description:
      'Measure reasoning, coding, agentic and instruction-following performance of an exact provider/model/effort '
      + 'on this harness using deterministic tasks. Results are stored with Wilson 95% intervals and shown by '
      + 'list_subagent_models. Each call makes up to maxRequests model calls and can incur provider cost. '
      + 'Infrastructure failures (rate limit, quota, auth) are reported separately and never scored as model failures.',
    parameters: {
      routes: {
        type: 'array', description: 'Exact routes to measure; omit to measure the current parent route.',
        items: {
          type: 'object', additionalProperties: false,
          properties: {
            provider: { type: 'string', required: true }, model: { type: 'string', required: true }, effort: { type: 'string' },
          },
        },
      },
      efforts: {
        type: 'array', description: 'Reasoning efforts to measure on each route; omit for the adapter default.',
        items: { type: 'string' },
      },
      axes: {
        type: 'array', description: 'Optional axes: agentic, coding, reasoning, instruction.',
        items: { type: 'string', enum: [...CALIBRATION_AXES] },
      },
      maxRequests: { type: 'integer', description: 'Maximum requests across this call, capped by configured maxRequests.' },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      if (active.size > 0) throw new Error('a calibration run is already in progress')
      const routes: { provider: string; model: string; effort?: string }[] = args.routes === undefined || args.routes.length === 0
        ? exec.agent === undefined ? [] : [{
          provider: exec.agent.model.current()?.provider ?? '',
          model: exec.agent.model.current()?.model ?? '',
        }]
        : args.routes.map(route => ({
          provider: route.provider, model: route.model,
          ...route.effort === undefined ? {} : { effort: route.effort },
        }))
      if (routes.length === 0 || routes.some(route => route.provider.trim() === '' || route.model.trim() === '')) {
        throw new Error('calibrate_models requires exact provider and model ids for every route')
      }
      const configuredLimit = args.maxRequests === undefined ? config.maxRequests : Math.min(args.maxRequests, config.maxRequests)
      if (!Number.isSafeInteger(configuredLimit) || configuredLimit < 1) throw new Error('calibrate_models maxRequests must be a positive integer')
      const efforts = args.efforts === undefined || args.efforts.length === 0 ? [''] : args.efforts
      const axes: CalibrationAxis[] | undefined = args.axes
      const lines: string[] = []
      active.add('run')
      try {
        for (const route of routes) {
          for (const effort of efforts) {
            exec.signal.throwIfAborted()
            const calibrated: CalibrationRoute = { provider: route.provider, model: route.model, effort }
            const result = await runCalibration(ctx, {
              route: calibrated,
              ...axes === undefined ? {} : { axes },
              limits: {
                concurrency: config.concurrency, maxRequests: configuredLimit, timeoutMs: config.timeoutMs,
                maxOutputTokens: config.maxOutputTokens, maxOutputBytes: config.maxOutputBytes,
              },
              store: store(),
              signal: exec.signal,
            })
            lines.push(`${calibrated.provider}/${calibrated.model}${effort === '' ? '' : `@${effort}`}: `
              + (result.record === undefined ? 'no scored tasks' : formatMeasured(result.record))
              + `; ${result.requestsUsed} requests this call, ${result.progress.requestsUsed} total, `
              + `${result.outcomes.filter(outcome => outcome.failure !== undefined).length} infrastructure failures`)
            for (const outcome of result.outcomes) {
              if (outcome.failure !== undefined) lines.push(`  ${outcome.taskId}: ${outcome.failure.kind}: ${outcome.failure.message}`)
            }
          }
        }
      } finally {
        active.delete('run')
      }
      return lines.join('\n')
    },
  }))
}

/** Tier names accepted by the calibration tool; kept for config catalog consumers. */
export const CALIBRATION_TIERS: readonly CalibrationTier[] = ['cheap', 'mid', 'strong']
