/**
 * Versioned calibration task set: small tasks with deterministic checkers that
 * inspect only complete model responses and declared task data. Every route is
 * scored by the same checks, so results are comparable across providers.
 * @module @deepseek-ai/dsh-model-intel/calibration-tasks
 */

/** Difficulty tier used to select tasks for one calibration run. */
export type CalibrationTier = 'cheap' | 'mid' | 'strong'

/** Capability axis measured by one task. */
export type CalibrationAxis = 'agentic' | 'coding' | 'reasoning' | 'instruction'

/** A stub tool exposed to the model for one agentic task. */
export interface CalibrationTool {
  readonly name: string
  readonly description: string
  readonly parameters: Record<string, unknown>
}

/** Expected tool call in a multi-step agentic task. */
export interface ExpectedToolCall {
  readonly name: string
  readonly arguments: Record<string, unknown>
}

/** Checker input: the complete assistant response for one task. */
export interface CalibrationResponse {
  /** Assistant text blocks concatenated in order. */
  readonly text: string
  /** Tool calls in emission order, with raw JSON argument strings. */
  readonly toolCalls: readonly { readonly name: string; readonly arguments: string }[]
}

/** One deterministic calibration task. */
export interface CalibrationTask {
  readonly id: string
  readonly axis: CalibrationAxis
  readonly tier: CalibrationTier
  /** Exact user prompt; stable within one task-set version. */
  readonly prompt: string
  /** Tool schemas admitted for this task; empty for non-agentic tasks. */
  readonly tools: readonly CalibrationTool[]
  /** Expected tool calls for agentic tasks, in order. */
  readonly expectedCalls?: readonly ExpectedToolCall[]
  /** Name of the function the coding checker executes. */
  readonly functionName?: string
  /** Inputs and exact expected outputs for coding tasks. */
  readonly testCases?: readonly { input: readonly number[]; output: number }[]
  /** Exact expected answer for reasoning tasks. */
  readonly expectedAnswer?: string
  /** Output-format rule id for instruction-following tasks. */
  readonly formatRule?: 'json-only' | 'single-word' | 'key-order' | 'no-prose'
  /** Return whether this response passes the task's deterministic check. */
  check(response: CalibrationResponse): boolean
}

/** Every checker works on detached model output; none reads credentials or state. */
export const TASK_SET_VERSION = 'calibration-v1'

const CALCULATOR_TOOL: CalibrationTool = {
  name: 'calculator',
  description: 'Compute the arithmetic expression exactly and return its integer result.',
  parameters: {
    type: 'object', additionalProperties: false, required: ['expression'],
    properties: { expression: { type: 'string' } },
  },
}

const LOOKUP_TOOL: CalibrationTool = {
  name: 'lookup',
  description: 'Look up a key in the fixture table and return its integer value.',
  parameters: {
    type: 'object', additionalProperties: false, required: ['key'],
    properties: { key: { type: 'string', enum: ['alpha', 'beta', 'gamma'] } },
  },
}

/**
 * Extract one JavaScript function declaration from a fenced or bare response.
 * @param text - assistant response text.
 * @param name - requested function name.
 * @returns the exact function source, or undefined when absent.
 */
function extractFunction(text: string, name: string): string | undefined {
  const start = text.indexOf(`function ${name}(`)
  if (start < 0) return undefined
  let depth = 0
  let opened = false
  for (let index = text.indexOf('{', start); index < text.length; index += 1) {
    const character = text[index]
    if (character === '{') {
      depth += 1
      opened = true
    } else if (character === '}' && opened) {
      depth -= 1
      if (depth === 0) return text.slice(start, index + 1)
    }
  }
  return undefined
}

/**
 * Compile and run a generated function against the task's cases.
 * @param text - assistant response text.
 * @param name - requested function name.
 * @param cases - inputs with exact expected outputs.
 * @returns whether every case passed.
 */
function passesFunction(text: string, name: string, cases: readonly { input: readonly number[]; output: number }[]): boolean {
  try {
    const source = extractFunction(text, name)
    if (source === undefined) return false
    // The checker executes bounded model-authored code with no harness bindings.
    // oxlint-disable-next-line typescript/no-implied-eval, typescript/no-unsafe-call -- the coding check executes the generated function.
    const compiled = Function(`"use strict"; ${source}; return ${name};`)() as (values: number[]) => number
    if (typeof compiled !== 'function' || cases.length === 0) return false
    return cases.every(({ input, output }) => {
      const actual = compiled([...input])
      return Number.isSafeInteger(actual) && actual === output
    })
  } catch {
    return false
  }
}

/**
 * Check well-formed JSON tool arguments and the expected ordered calls.
 * @param response - complete assistant response.
 * @param expected - expected calls in emission order.
 * @returns whether the calls match exactly.
 */
function toolCallsMatch(response: CalibrationResponse, expected: readonly ExpectedToolCall[]): boolean {
  if (response.toolCalls.length !== expected.length) return false
  return expected.every((call, index) => {
    const actual = response.toolCalls[index]
    if (actual === undefined || actual.name !== call.name) return false
    try {
      const args: unknown = JSON.parse(actual.arguments)
      if (args === null || typeof args !== 'object' || Array.isArray(args)) return false
      const record = args as Record<string, unknown>
      return Object.keys(record).every(key => key in call.arguments)
        && Object.entries(call.arguments).every(([key, value]) => record[key] === value)
    } catch {
      return false
    }
  })
}

/**
 * Build one agentic task whose stub tool must be called with exact arguments.
 * @param id - stable task id.
 * @param tier - difficulty tier.
 * @param prompt - exact user prompt.
 * @param tools - admitted stub tool schemas.
 * @param expected - expected ordered tool calls.
 * @returns the task.
 */
function agentic(
  id: string, tier: CalibrationTier, prompt: string, tools: readonly CalibrationTool[], expected: readonly ExpectedToolCall[],
): CalibrationTask {
  return { id, axis: 'agentic', tier, prompt, tools, expectedCalls: expected, check: response => toolCallsMatch(response, expected) }
}

/**
 * Build one coding task checked by executing the generated function.
 * @param id - stable task id.
 * @param tier - difficulty tier.
 * @param prompt - exact user prompt.
 * @param name - required function name.
 * @param cases - test cases with exact expected outputs.
 * @returns the task.
 */
function coding(
  id: string, tier: CalibrationTier, prompt: string, name: string, cases: readonly { input: readonly number[]; output: number }[],
): CalibrationTask {
  return {
    id, axis: 'coding', tier, prompt, tools: [], functionName: name, testCases: cases,
    check: response => passesFunction(response.text, name, cases),
  }
}

/**
 * Build one exact-answer reasoning task.
 * @param id - stable task id.
 * @param tier - difficulty tier.
 * @param prompt - exact user prompt.
 * @param answer - exact expected response.
 * @returns the task.
 */
function reasoning(id: string, tier: CalibrationTier, prompt: string, answer: string): CalibrationTask {
  return {
    id, axis: 'reasoning', tier, prompt, tools: [], expectedAnswer: answer,
    check: response => response.text.trim() === answer,
  }
}

/**
 * Build one exact-format instruction-following task.
 * @param id - stable task id.
 * @param tier - difficulty tier.
 * @param prompt - exact user prompt.
 * @param rule - declared format family.
 * @param check - deterministic format check.
 * @returns the task.
 */
function instruction(id: string, tier: CalibrationTier, prompt: string, rule: NonNullable<CalibrationTask['formatRule']>, check: (response: CalibrationResponse) => boolean): CalibrationTask {
  return { id, axis: 'instruction', tier, prompt, tools: [], formatRule: rule, check }
}

const tasks: CalibrationTask[] = [
  agentic('agentic-calc-single', 'cheap',
    'Use the calculator tool once with the exact expression "12*7" and then stop. Do not answer in prose.',
    [CALCULATOR_TOOL], [{ name: 'calculator', arguments: { expression: '12*7' } }]),
  agentic('agentic-lookup-single', 'cheap',
    'Call the lookup tool once with key gamma. Make exactly one tool call and stop.',
    [LOOKUP_TOOL], [{ name: 'lookup', arguments: { key: 'gamma' } }]),
  agentic('agentic-lookup-two', 'mid',
    'Call the lookup tool twice, first with key alpha and then with key beta. Stop after the second call.',
    [LOOKUP_TOOL], [
      { name: 'lookup', arguments: { key: 'alpha' } }, { name: 'lookup', arguments: { key: 'beta' } },
    ]),
  agentic('agentic-calc-two', 'mid',
    'Call the calculator tool twice in this order: expression "1+1", then "9-4". Stop after the second call.',
    [CALCULATOR_TOOL], [
      { name: 'calculator', arguments: { expression: '1+1' } }, { name: 'calculator', arguments: { expression: '9-4' } },
    ]),
  agentic('agentic-calc-then-lookup', 'strong',
    'Call the calculator tool once with expression "3+4", then call the lookup tool once with key gamma. Make the two calls in that exact order and stop.',
    [CALCULATOR_TOOL, LOOKUP_TOOL], [
      { name: 'calculator', arguments: { expression: '3+4' } }, { name: 'lookup', arguments: { key: 'gamma' } },
    ]),
  agentic('agentic-calc-negative', 'mid',
    'Call the calculator tool once with the exact expression "-3*8" and then stop.',
    [CALCULATOR_TOOL], [{ name: 'calculator', arguments: { expression: '-3*8' } }]),
  agentic('agentic-lookup-three', 'strong',
    'Call the lookup tool three times in this exact order: key beta, key alpha, key gamma. Stop after the third call.',
    [LOOKUP_TOOL], [
      { name: 'lookup', arguments: { key: 'beta' } },
      { name: 'lookup', arguments: { key: 'alpha' } },
      { name: 'lookup', arguments: { key: 'gamma' } },
    ]),

  coding('coding-sum-array', 'cheap',
    'Write a JavaScript function `function sumArray(values) { ... }` that returns the sum of an array of integers. Output the function declaration only.',
    'sumArray', [{ input: [1, 2, 3], output: 6 }, { input: [-4, 5], output: 1 }, { input: [], output: 0 }]),
  coding('coding-sum-positive', 'cheap',
    'Write a JavaScript function `function sumPositive(values) { ... }` that returns the sum of the positive integers in an array. Output the function declaration only.',
    'sumPositive', [{ input: [1, -2, 3], output: 4 }, { input: [-5, 0], output: 0 }, { input: [7], output: 7 }]),
  coding('coding-max-array', 'mid',
    'Write a JavaScript function `function maxArray(values) { ... }` that returns the largest integer in a nonempty array. Output the function declaration only.',
    'maxArray', [{ input: [3, 9, 2], output: 9 }, { input: [-5, -2], output: -2 }, { input: [7], output: 7 }]),
  coding('coding-product-array', 'mid',
    'Write a JavaScript function `function productArray(values) { ... }` that returns the product of an array of integers (the empty array has product 1). Output the function declaration only.',
    'productArray', [{ input: [2, 3, 4], output: 24 }, { input: [-2, 5], output: -10 }, { input: [], output: 1 }]),
  coding('coding-count-even', 'strong',
    'Write a JavaScript function `function countEven(values) { ... }` that returns how many integers in the array are even (including negatives and zero). Output the function declaration only.',
    'countEven', [{ input: [1, 2, 3, 4], output: 2 }, { input: [-2, 0, 7], output: 2 }, { input: [], output: 0 }]),
  coding('coding-second-largest', 'strong',
    'Write a JavaScript function `function secondLargest(values) { ... }` that returns the second-largest distinct integer in a nonempty array of at least two distinct integers. Output the function declaration only.',
    'secondLargest', [{ input: [5, 1, 3], output: 3 }, { input: [9, 9, 7, 2], output: 7 }]),

  reasoning('reasoning-arithmetic', 'cheap',
    'Compute 47 * 13. Answer with the integer and nothing else.', '611'),
  reasoning('reasoning-remainder', 'cheap',
    'Compute the remainder when 100 is divided by 7. Answer with the integer and nothing else.', '2'),
  reasoning('reasoning-parity', 'mid',
    'Is 2026 divisible by 4? Answer exactly "no" in lowercase and nothing else.', 'no'),
  reasoning('reasoning-average', 'mid',
    'What is the arithmetic mean of 4, 8, and 12? Answer with the integer and nothing else.', '8'),
  reasoning('reasoning-order', 'strong',
    'A box holds 3 red, 5 blue, and 2 green balls. One ball is drawn at random. What is the probability it is NOT green? Answer as a simplified fraction like "4/5" and nothing else.', '4/5'),

  instruction('instruction-json-only', 'cheap',
    'Return only a JSON object with exactly one key "ok" set to true. No code fences, no prose.', 'json-only', (response) => {
      try {
        const parsed: unknown = JSON.parse(response.text.trim())
        return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
          && Object.keys(parsed).length === 1 && (parsed as { ok?: unknown }).ok === true
      } catch {
        return false
      }
    }),
  instruction('instruction-uppercase', 'cheap',
    'Reply with exactly one uppercase word: the capital of Japan. No punctuation, no prose.',
    'single-word', response => response.text.trim() === 'TOKYO'),
  instruction('instruction-single-word', 'mid',
    'Reply with exactly one lowercase word: the capital of France. No punctuation, no prose.', 'single-word',
    response => response.text.trim() === 'paris'),
  instruction('instruction-json-numbers', 'mid',
    'Return only a JSON object with exactly one key "values" holding the array [1,2,3]. No code fences, no prose.',
    'json-only', response => response.text.trim() === '{"values":[1,2,3]}'),
  instruction('instruction-key-order', 'strong',
    'Return only a JSON object with exactly two keys in this order: "z" first with value 1, then "a" with value 2. No code fences, no prose.', 'key-order',
    response => response.text.trim() === '{"z":1,"a":2}'),
  instruction('instruction-no-prose', 'strong',
    'Answer with only the three-letter ISO country code for Germany, in uppercase. No punctuation, no explanation.',
    'no-prose', response => response.text.trim() === 'DEU'),
]

/** All tasks in the versioned set. */
export const CALIBRATION_TASKS: readonly CalibrationTask[] = Object.freeze(tasks)

/**
 * Select tasks for one run by axes and tiers, in stable set order.
 * @param axes - axis filter; omit for every axis.
 * @param tiers - difficulty filter; omit for every tier.
 * @returns the matching tasks.
 */
export function selectTasks(
  axes: readonly CalibrationAxis[] | undefined,
  tiers: readonly CalibrationTier[] | undefined,
): CalibrationTask[] {
  return CALIBRATION_TASKS.filter(task =>
    (axes === undefined || axes.includes(task.axis)) && (tiers === undefined || tiers.includes(task.tier)))
}

/**
 * Run the deterministic checker for one task.
 * @param task - the task whose check applies.
 * @param response - the complete assistant response for that task.
 * @returns whether the response passed.
 */
export function checkTask(task: CalibrationTask, response: CalibrationResponse): boolean {
  return task.check(response)
}

/** Stable task ids for tests and resumable progress. */
export const CALIBRATION_TASK_IDS: readonly string[] = Object.freeze(tasks.map(task => task.id))
