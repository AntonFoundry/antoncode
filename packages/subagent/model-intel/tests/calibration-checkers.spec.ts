import { describe, expect, it } from 'vitest'
import { CALIBRATION_TASKS, TASK_SET_VERSION, checkTask, selectTasks } from '../src/calibration-tasks.ts'
import type { CalibrationResponse } from '../src/calibration-tasks.ts'

/** Find one task by id; the set is versioned and ids are unique. */
function task(id: string) {
  const found = CALIBRATION_TASKS.find(candidate => candidate.id === id)
  if (found === undefined) throw new Error(`missing task ${id}`)
  return found
}

/** Build a response with optional text and tool calls. */
function response(text: string, toolCalls: CalibrationResponse['toolCalls'] = []): CalibrationResponse {
  return { text, toolCalls }
}

describe('calibration task set', () => {
  it('covers four axes across three tiers in a versioned set', () => {
    expect(TASK_SET_VERSION).toBe('calibration-v1')
    expect(CALIBRATION_TASKS.length).toBeGreaterThanOrEqual(20)
    expect(CALIBRATION_TASKS.length).toBeLessThanOrEqual(30)
    expect(new Set(CALIBRATION_TASKS.map(candidate => candidate.id)).size).toBe(CALIBRATION_TASKS.length)
    expect(new Set(CALIBRATION_TASKS.map(candidate => candidate.axis))).toEqual(new Set(['agentic', 'coding', 'reasoning', 'instruction']))
    expect(new Set(CALIBRATION_TASKS.map(candidate => candidate.tier))).toEqual(new Set(['cheap', 'mid', 'strong']))
    expect(selectTasks(['coding'], ['cheap']).map(candidate => candidate.id)).toContain('coding-sum-array')
    expect(selectTasks([], []).length).toBe(0)
  })

  it('checks well-formed tool calls with exact ordered arguments', () => {
    const single = task('agentic-calc-single')
    expect(checkTask(single, response('', [{ name: 'calculator', arguments: '{"expression":"12*7"}' }]))).toBe(true)
    expect(checkTask(single, response('42', [{ name: 'calculator', arguments: '{"expression":"12*7"}' }]))).toBe(true)
    expect(checkTask(single, response('', [{ name: 'calculator', arguments: '{bad json' }]))).toBe(false)
    expect(checkTask(single, response('', [{ name: 'other', arguments: '{"expression":"12*7"}' }]))).toBe(false)
    const two = task('agentic-lookup-two')
    expect(checkTask(two, response('', [
      { name: 'lookup', arguments: '{"key":"alpha"}' },
      { name: 'lookup', arguments: '{"key":"beta"}' },
    ]))).toBe(true)
    expect(checkTask(two, response('', [
      { name: 'lookup', arguments: '{"key":"beta"}' },
      { name: 'lookup', arguments: '{"key":"alpha"}' },
    ]))).toBe(false)
  })

  it('compiles and runs generated functions against test cases', () => {
    const coding = task('coding-sum-array')
    expect(checkTask(coding, response('```js\nfunction sumArray(values) { return values.reduce((a, b) => a + b, 0) }\n```'))).toBe(true)
    expect(checkTask(coding, response('function sumArray(values) { return 0 }'))).toBe(false)
    expect(checkTask(coding, response('no function here'))).toBe(false)
    const secondLargest = task('coding-second-largest')
    expect(checkTask(secondLargest, response('function secondLargest(v) { const s = [...new Set(v)].sort((a,b)=>b-a); return s[1] }'))).toBe(true)
  })

  it('checks exact reasoning answers and strict output formats', () => {
    expect(checkTask(task('reasoning-arithmetic'), response('611'))).toBe(true)
    expect(checkTask(task('reasoning-arithmetic'), response('The answer is 611'))).toBe(false)
    expect(checkTask(task('instruction-json-only'), response('{"ok":true}'))).toBe(true)
    expect(checkTask(task('instruction-json-only'), response('```json\n{"ok":true}\n```'))).toBe(false)
    expect(checkTask(task('instruction-key-order'), response('{"z":1,"a":2}'))).toBe(true)
    expect(checkTask(task('instruction-key-order'), response('{"a":2,"z":1}'))).toBe(false)
  })
})
