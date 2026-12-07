/**
 * Durable measured calibration records. Each record is one exact
 * provider/model/effort/task-set combination; records are read from
 * `$DSH_HOME/model-intel-calibration.json` and expire after a configured age.
 * No process-global caches or singletons are owned here.
 * @module @deepseek-ai/dsh-model-intel/calibration-store
 */

import { open } from 'node:fs/promises'
import { writeFileAtomic, withFileLock } from '@deepseek-ai/dsh-atomic-write'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import type { CalibrationAxis } from './calibration-tasks.ts'

/** The four discovery axes plus strict instruction following. */
export const CALIBRATION_AXES = ['agentic', 'coding', 'reasoning', 'instruction'] as const
/** Task category with a measured calibration score. */
export type MeasuredAxis = CalibrationAxis

/** One measured per-axis result with a Wilson 95% interval. */
export interface MeasuredAxisScore {
  readonly passed: number
  readonly samples: number
  /** Observed pass rate, 0-1. */
  readonly passRate: number
  /** Wilson score interval bounds, both 0-1. */
  readonly interval: readonly [number, number]
}

/** One measured provider/model/effort/task-set record. */
export interface CalibrationRecord {
  readonly version: 1
  readonly provider: string
  readonly model: string
  /** Empty string means the adapter's default effort. */
  readonly effort: string
  readonly taskSetVersion: string
  /** ISO-8601 completion time. */
  readonly measuredAt: string
  readonly axes: Partial<Record<MeasuredAxis, MeasuredAxisScore>>
  /** Median end-to-end request latency in milliseconds. */
  readonly medianLatencyMs: number
  /** Total input plus output tokens observed across all requests. */
  readonly tokens: number
  /** Requests skipped because of infrastructure failures; not model failures. */
  readonly infrastructureFailures: number
}

/** Persisted document shape. */
export interface CalibrationDocument {
  readonly version: 1
  readonly records: readonly CalibrationRecord[]
}

/** Options for reading and committing records. */
export interface CalibrationStoreOptions {
  /** Maximum age of a record in hours; nonpositive disables reading. */
  readonly maxAgeHours: number
  /** Maximum bytes accepted from the persisted document. */
  readonly maxBytes?: number
  /** Override the persisted file path, for tests. */
  readonly filePath?: string
}

/**
 * Identify a calibration record across runs.
 * @param route - measured provider, model, and reasoning effort.
 * @param taskSetVersion - version of the task fixtures.
 * @returns stable key for the route and task-set version.
 */
export function calibrationKey(route: { provider: string; model: string; effort: string }, taskSetVersion: string): string {
  return JSON.stringify([route.provider, route.model, route.effort, taskSetVersion])
}

/**
 * Wilson score interval at 95% confidence (z = 1.96). Returns [0, 0] for no
 * samples and clamps all values to [0, 1].
 * @param passed - number of passing samples.
 * @param samples - total samples.
 * @returns lower and upper bounds.
 */
export function wilsonInterval(passed: number, samples: number): readonly [number, number] {
  if (samples <= 0) return [0, 0]
  const z = 1.96
  const p = passed / samples
  const z2 = z * z
  const denominator = 1 + z2 / samples
  const center = (p + z2 / (2 * samples)) / denominator
  const margin = z * Math.sqrt((p * (1 - p) + z2 / (4 * samples)) / samples) / denominator
  return [Math.max(0, center - margin), Math.min(1, center + margin)]
}

/**
 * Compute one axis score from per-task outcomes.
 * @param passed - passing samples on this axis.
 * @param samples - total samples on this axis.
 * @returns the measured score with its interval.
 */
export function axisScore(passed: number, samples: number): MeasuredAxisScore {
  return { passed, samples, passRate: samples === 0 ? 0 : passed / samples, interval: wilsonInterval(passed, samples) }
}

/**
 * Read all records that are structurally valid and still fresh.
 * @param options - store options including max age and optional path override.
 * @param now - host epoch milliseconds used for freshness.
 * @returns detached fresh records; an absent or invalid file yields none.
 */
export async function readCalibrationRecords(options: CalibrationStoreOptions, now = Date.now()): Promise<CalibrationRecord[]> {
  if (!Number.isFinite(options.maxAgeHours) || options.maxAgeHours <= 0) return []
  const path = options.filePath ?? dshHomePath('model-intel-calibration.json')
  let text: string
  try {
    const maxBytes = options.maxBytes ?? 1_000_000
    const handle = await open(path, 'r')
    try {
      const buffer = Buffer.alloc(maxBytes + 1)
      let length = 0
      while (length < buffer.length) {
        const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null)
        if (bytesRead === 0) break
        length += bytesRead
      }
      if (length > maxBytes) return []
      text = buffer.subarray(0, length).toString('utf8')
    } finally {
      await handle.close()
    }
  } catch {
    return []
  }
  try {
    const parsed: unknown = JSON.parse(text)
    if (!isRecord(parsed) || parsed.version !== 1 || !Array.isArray(parsed.records)) return []
    const records = parsed.records.filter((candidate: unknown): candidate is CalibrationRecord => isRecord(candidate)
      && candidate.version === 1 && textField(candidate.provider) && textField(candidate.model)
      && typeof candidate.effort === 'string' && textField(candidate.taskSetVersion)
      && typeof candidate.measuredAt === 'string' && isRecord(candidate.axes)
      && validAxes(candidate.axes) && validMetric(candidate.medianLatencyMs) && validMetric(candidate.tokens)
      && validMetric(candidate.infrastructureFailures))
    const maxAgeMs = options.maxAgeHours * 3_600_000
    return records.filter((record) => {
      const measuredAt = Date.parse(record.measuredAt)
      return Number.isFinite(measuredAt) && measuredAt <= now && now - measuredAt <= maxAgeMs
    })
  } catch {
    return []
  }
}

/**
 * Replace the complete calibration document atomically under a writer lock.
 * @param records - complete next record set.
 * @param options - store options including optional path override.
 * @returns after the replacement commits.
 */
export async function writeCalibrationRecords(records: readonly CalibrationRecord[], options: CalibrationStoreOptions): Promise<void> {
  const path = options.filePath ?? dshHomePath('model-intel-calibration.json')
  const encoded = `${JSON.stringify({ version: 1, records }, null, 2)}\n`
  await withFileLock(path, () => writeFileAtomic(path, encoded, { mode: 0o600, dirMode: 0o700 }), { waitMs: 0 })
}

/**
 * Upsert one record by route, effort, and task-set version. Fresh records for
 * other routes survive; stale or invalid records are dropped at commit.
 * @param record - complete measured record to store.
 * @param options - store options.
 * @param now - host epoch milliseconds used for freshness.
 * @returns the committed document.
 */
export async function putCalibrationRecord(
  record: CalibrationRecord, options: CalibrationStoreOptions, now = Date.now(),
): Promise<CalibrationDocument> {
  const existing = await readCalibrationRecords(options, now)
  const key = calibrationKey(record, record.taskSetVersion)
  const records = [...existing.filter(candidate => calibrationKey(candidate, candidate.taskSetVersion) !== key), record]
  await writeCalibrationRecords(records, options)
  return { version: 1, records }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function textField(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0
}

function validMetric(value: unknown): boolean {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function validAxes(value: Record<string, unknown>): boolean {
  if (Object.keys(value).some(key => !CALIBRATION_AXES.includes(key as MeasuredAxis))) return false
  return Object.values(value).every((score) => {
    if (!isRecord(score) || !validMetric(score.passed) || !validMetric(score.samples)
      || !validMetric(score.passRate) || !Array.isArray(score.interval) || score.interval.length !== 2
      || !score.interval.every(validMetric)) return false
    const passed = score.passed as number
    const samples = score.samples as number
    return !Number.isInteger(passed) || !Number.isInteger(samples) || passed <= samples
  })
}
