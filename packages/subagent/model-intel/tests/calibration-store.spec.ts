import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { axisScore, putCalibrationRecord, readCalibrationRecords, wilsonInterval } from '../src/calibration-store.ts'
import type { CalibrationRecord } from '../src/calibration-store.ts'

let directory: string
let path: string

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'dsh-calibration-store-'))
  path = join(directory, 'records.json')
})

afterEach(async () => {
  await rm(directory, { recursive: true, force: true })
})

/** Build one well-formed record at an explicit time. */
function record(measuredAt: string, model = 'model-a'): CalibrationRecord {
  return {
    version: 1, provider: 'provider', model, effort: '', taskSetVersion: 'calibration-v1',
    measuredAt, axes: { coding: axisScore(8, 10) }, medianLatencyMs: 120, tokens: 500,
    infrastructureFailures: 0,
  }
}

describe('calibration store', () => {
  it('computes bounded Wilson intervals including degenerate cases', () => {
    expect(wilsonInterval(0, 0)).toEqual([0, 0])
    const all = wilsonInterval(10, 10)
    const none = wilsonInterval(0, 10)
    const half = wilsonInterval(5, 10)
    expect(all[0]).toBeLessThanOrEqual(1)
    expect(none[1]).toBeGreaterThanOrEqual(0)
    expect(half[0]).toBeLessThan(0.5)
    expect(half[1]).toBeGreaterThan(0.5)
    expect(axisScore(3, 4).passRate).toBe(0.75)
  })

  it('upserts by route, effort and task set and expires old records', async () => {
    const now = Date.parse('2026-11-10T12:00:00Z')
    const options = { maxAgeHours: 14, filePath: path }
    await putCalibrationRecord(record('2026-11-10T11:00:00Z'), options, now)
    await putCalibrationRecord(record('2026-11-10T11:30:00Z', 'model-b'), options, now)
    let records = await readCalibrationRecords(options, now)
    expect(records.map(candidate => candidate.model).sort()).toEqual(['model-a', 'model-b'])
    await putCalibrationRecord(record('2026-11-10T11:45:00Z', 'model-a'), options, now)
    records = await readCalibrationRecords(options, now)
    expect(records).toHaveLength(2)
    expect(records.find(candidate => candidate.model === 'model-a')?.measuredAt).toBe('2026-11-10T11:45:00Z')
    expect(await readCalibrationRecords({ ...options, maxAgeHours: 0 }, now)).toEqual([])
    expect(await readCalibrationRecords(options, now + 15 * 3_600_000)).toEqual([])
    expect(await readCalibrationRecords(options, now - 3_600_000)).toEqual([])
  })

  it('ignores invalid documents and rejects records with invalid axes', async () => {
    const now = Date.now()
    const options = { maxAgeHours: 14, filePath: path }
    await writeFile(path, '{ not json')
    expect(await readCalibrationRecords(options, now)).toEqual([])
    await writeFile(path, JSON.stringify({ version: 1, records: [record(new Date(now - 1000).toISOString())] }))
    expect(await readCalibrationRecords(options, now)).toHaveLength(1)
    await writeFile(path, JSON.stringify({ version: 1, records: [{
      ...record(new Date(now - 1000).toISOString()), axes: { coding: { passed: 12, samples: 10, passRate: 1.2, interval: [0, 1] } },
    }] }))
    expect(await readCalibrationRecords(options, now)).toEqual([])
  })
})
