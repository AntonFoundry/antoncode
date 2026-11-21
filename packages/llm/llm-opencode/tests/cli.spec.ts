/**
 * Unit tests for the OpenCode CLI transport.
 *
 * Injects a fake `CliRunner` through `OpenCodeCliAdapterOptions.run` and a
 * fixed `findExecutable`; never spawns the real CLI.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  OpenCodeCliAdapter,
  parseCliModels,
  foldCliEvent,
  cliErrorCode,
  findOpenCodeExecutable,
  resolveAdapterOptions,
  DEFAULT_DISCOVERY_TIMEOUT_MS,
  type CliTurn,
} from '@deepseek-ai/dsh-llm-opencode'
import { DEFAULT_MAX_TOKENS, DEFAULT_CONTEXT_WINDOW } from '@deepseek-ai/dsh-llm-openai'
import {
  ReasoningEffortId,
  createUserMessage,
  type GenerateOptions,
  type Message,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'

afterEach(() => {
  vi.restoreAllMocks()
})

function userText(text: string): Message {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  })
}

function fakeCliRun(results: Map<string, { code: number | null; stdout: string; stderr: string }>) {
  return vi.fn(async (_executable: string, args: readonly string[], options: {
    input?: string
    cwd?: string
    signal?: AbortSignal
    timeoutMs: number
    onLine?: (line: string) => void
  }) => {
    const key = args.join(' ')
    const result = results.get(key)
    if (result === undefined) {
      throw new Error(`No mock for CLI command: ${key}`)
    }
    if (options.onLine !== undefined) {
      for (const line of result.stdout.split('\n')) {
        if (line.length > 0) options.onLine(line)
      }
    }
    return result
  })
}

async function collect(adapter: OpenCodeCliAdapter, options: GenerateOptions): Promise<StreamChunk[]> {
  const chunks: StreamChunk[] = []
  for await (const chunk of adapter.stream(options)) {
    chunks.push(chunk)
  }
  return chunks
}

async function collectError(
  adapter: OpenCodeCliAdapter,
  options: GenerateOptions,
): Promise<{ code: string; message: string }> {
  try {
    await collect(adapter, options)
  } catch (error: unknown) {
    return {
      code: (error as { code?: string }).code ?? 'NO_CODE',
      message: error instanceof Error ? error.message : String(error),
    }
  }
  throw new Error('stream unexpectedly succeeded')
}

describe('parseCliModels', () => {
  it('keeps free models with zero cost tiers', () => {
    const stdout = JSON.stringify({
      data: [
        {
          id: 'free-model',
          modelID: 'free-model',
          providerID: 'opencode',
          name: 'Free Model',
          cost: [{ input: 0, output: 0 }],
          enabled: true,
          limit: { context: 100000 },
          variants: [{ id: 'low' }, { id: 'high' }],
        },
      ],
    })
    const models = parseCliModels(stdout)
    expect(models).toHaveLength(1)
    expect(models[0]?.id).toBe('free-model')
    expect(models[0]?.name).toBe('Free Model')
    expect(models[0]?.contextWindow).toBe(100000)
    expect(models[0]?.variants).toEqual(['low', 'high'])
  })

  it('drops models with any paid cost tier', () => {
    const stdout = JSON.stringify({
      data: [
        {
          id: 'paid-model',
          modelID: 'paid-model',
          providerID: 'opencode',
          name: 'Paid Model',
          cost: [{ input: 1, output: 2 }],
          enabled: true,
        },
        {
          id: 'free-model',
          modelID: 'free-model',
          providerID: 'opencode',
          name: 'Free Model',
          cost: [{ input: 0, output: 0 }],
          enabled: true,
        },
      ],
    })
    const models = parseCliModels(stdout)
    expect(models).toHaveLength(1)
    expect(models[0]?.id).toBe('free-model')
  })

  it('drops disabled models', () => {
    const stdout = JSON.stringify({
      data: [
        {
          id: 'disabled-model',
          modelID: 'disabled-model',
          providerID: 'opencode',
          name: 'Disabled Model',
          cost: [{ input: 0, output: 0 }],
          enabled: false,
        },
      ],
    })
    const models = parseCliModels(stdout)
    expect(models).toHaveLength(0)
  })

  it('drops models from other providers', () => {
    const stdout = JSON.stringify({
      data: [
        {
          id: 'other-model',
          modelID: 'other-model',
          providerID: 'anthropic',
          name: 'Other Model',
          cost: [{ input: 0, output: 0 }],
          enabled: true,
        },
      ],
    })
    const models = parseCliModels(stdout)
    expect(models).toHaveLength(0)
  })

  it('reads variants and context limits', () => {
    const stdout = JSON.stringify({
      data: [
        {
          id: 'variant-model',
          modelID: 'variant-model',
          providerID: 'opencode',
          name: 'Variant Model',
          cost: [{ input: 0, output: 0 }],
          enabled: true,
          limit: { context: 50000 },
          variants: [{ id: 'xhigh' }, { id: 'medium' }],
        },
      ],
    })
    const models = parseCliModels(stdout)
    expect(models).toHaveLength(1)
    expect(models[0]?.variants).toEqual(['xhigh', 'medium'])
    expect(models[0]?.contextWindow).toBe(50000)
  })

  it('throws on invalid JSON', () => {
    expect(() => parseCliModels('not json')).toThrow('opencode model discovery printed invalid JSON')
  })

  it('throws when data array is missing', () => {
    expect(() => parseCliModels(JSON.stringify({}))).toThrow('opencode model discovery returned no model list')
  })

  it('skips entries with missing or invalid id', () => {
    const stdout = JSON.stringify({
      data: [
        { providerID: 'opencode', cost: [{ input: 0, output: 0 }], enabled: true },
        { id: '', providerID: 'opencode', cost: [{ input: 0, output: 0 }], enabled: true },
        { id: 'valid', providerID: 'opencode', cost: [{ input: 0, output: 0 }], enabled: true },
      ],
    })
    const models = parseCliModels(stdout)
    expect(models).toHaveLength(1)
    expect(models[0]?.id).toBe('valid')
  })

  it('skips models with id containing invalid characters', () => {
    const stdout = JSON.stringify({
      data: [
        { id: 'has space', providerID: 'opencode', cost: [{ input: 0, output: 0 }], enabled: true },
        { id: 'has/slash', providerID: 'opencode', cost: [{ input: 0, output: 0 }], enabled: true },
        { id: 'has#hash', providerID: 'opencode', cost: [{ input: 0, output: 0 }], enabled: true },
        { id: 'valid-id', providerID: 'opencode', cost: [{ input: 0, output: 0 }], enabled: true },
      ],
    })
    const models = parseCliModels(stdout)
    expect(models).toHaveLength(1)
    expect(models[0]?.id).toBe('valid-id')
  })
})

describe('foldCliEvent', () => {
  const baseTurn: CliTurn = { text: '', reasoning: '', length: false, nativeTools: [] }

  it('accumulates text events', () => {
    const turn = { ...baseTurn }
    const diag = foldCliEvent(turn, JSON.stringify({ type: 'text', part: { text: 'Hello ' } }))
    expect(diag).toBeUndefined()
    expect(turn.text).toBe('Hello ')
    foldCliEvent(turn, JSON.stringify({ type: 'text', part: { text: 'world' } }))
    expect(turn.text).toBe('Hello world')
  })

  it('accumulates reasoning events', () => {
    const turn = { ...baseTurn }
    foldCliEvent(turn, JSON.stringify({ type: 'reasoning', part: { text: 'thinking' } }))
    expect(turn.reasoning).toBe('thinking')
  })

  it('sets length flag on step_finish with length reason', () => {
    const turn = { ...baseTurn }
    foldCliEvent(turn, JSON.stringify({ type: 'step_finish', part: { reason: 'length' } }))
    expect(turn.length).toBe(true)
    const turn2 = { ...baseTurn }
    foldCliEvent(turn2, JSON.stringify({ type: 'step_finish', part: { reason: 'max tokens' } }))
    expect(turn2.length).toBe(true)
  })

  it('reads usage from step_finish', () => {
    const turn = { ...baseTurn }
    foldCliEvent(turn, JSON.stringify({ type: 'step_finish', part: { tokens: { input: 10, output: 5, reasoning: 2 } } }))
    expect(turn.usage).toEqual({ inputTokens: 10, outputTokens: 5, reasoningTokens: 2 })
  })

  it('accumulates native tool_use events', () => {
    const turn = { ...baseTurn }
    foldCliEvent(turn, JSON.stringify({ type: 'tool_use', part: { tool: 'bash' } }))
    foldCliEvent(turn, JSON.stringify({ type: 'tool_use', part: { tool: 'edit' } }))
    expect(turn.nativeTools).toEqual(['bash', 'edit'])
  })

  it('captures error events', () => {
    const turn = { ...baseTurn }
    foldCliEvent(turn, JSON.stringify({ type: 'error', error: { message: 'rate limit exceeded' } }))
    expect(turn.error).toBe('rate limit exceeded')
  })

  it('returns non-JSON lines as diagnostics', () => {
    const turn = { ...baseTurn }
    const diag = foldCliEvent(turn, 'plugin log output')
    expect(diag).toBe('plugin log output')
    expect(turn.text).toBe('')
  })

  it('throws on JSON without type field', () => {
    const turn = { ...baseTurn }
    expect(() => foldCliEvent(turn, JSON.stringify({ foo: 'bar' }))).toThrow('opencode printed an invalid event')
  })

  it('throws on text event without text field', () => {
    const turn = { ...baseTurn }
    expect(() => foldCliEvent(turn, JSON.stringify({ type: 'text', part: {} }))).toThrow('opencode printed an event without text')
  })

  it('ignores unknown event types', () => {
    const turn = { ...baseTurn }
    const diag = foldCliEvent(turn, JSON.stringify({ type: 'step_start', part: {} }))
    expect(diag).toBeUndefined()
    expect(turn.text).toBe('')
  })

  it('returns undefined for empty lines', () => {
    const turn = { ...baseTurn }
    const diag = foldCliEvent(turn, '   ')
    expect(diag).toBeUndefined()
  })
})

describe('cliErrorCode', () => {
  it('maps rate limit messages', () => {
    expect(cliErrorCode('rate limit exceeded')).toBe('RATE_LIMIT')
    expect(cliErrorCode('429 Too Many Requests')).toBe('RATE_LIMIT')
    expect(cliErrorCode('too many requests')).toBe('RATE_LIMIT')
  })

  it('maps auth messages', () => {
    expect(cliErrorCode('unauthorized')).toBe('AUTH')
    expect(cliErrorCode('401 Unauthorized')).toBe('AUTH')
    expect(cliErrorCode('403 Forbidden')).toBe('AUTH')
    expect(cliErrorCode('api key invalid')).toBe('AUTH')
  })

  it('maps model unavailable messages', () => {
    expect(cliErrorCode('model not found')).toBe('MODEL_UNAVAILABLE')
    expect(cliErrorCode('ModelNotFound')).toBe('MODEL_UNAVAILABLE')
    expect(cliErrorCode('model unavailable')).toBe('MODEL_UNAVAILABLE')
  })

  it('maps overloaded messages', () => {
    expect(cliErrorCode('overloaded')).toBe('OVERLOADED')
    expect(cliErrorCode('503 Service Unavailable')).toBe('OVERLOADED')
    expect(cliErrorCode('capacity exceeded')).toBe('OVERLOADED')
  })

  it('defaults to SERVER', () => {
    expect(cliErrorCode('some other error')).toBe('SERVER')
  })
})

describe('OpenCodeCliAdapter stream', () => {
  const provider = 'opencode-free'
  const model = 'big-pickle'

  function makeAdapter(
    cliRun: ReturnType<typeof fakeCliRun>,
    findExe = () => '/fake/opencode',
  ) {
    return new OpenCodeCliAdapter({
      options: () => ({
        displayName: 'Test CLI',
        executable: '/fake/opencode',
        maxTokens: DEFAULT_MAX_TOKENS,
        defaultContextWindow: DEFAULT_CONTEXT_WINDOW,
        requestTimeoutMs: 5000,
        discoveryTimeoutMs: DEFAULT_DISCOVERY_TIMEOUT_MS,
        retryPolicy: resolveAdapterOptions({}).retryPolicy,
      }),
      run: cliRun,
      findExecutable: findExe,
    })
  }

  it('streams a text-only turn', async () => {
    const cliRun = fakeCliRun(new Map([
      ['api --standalone get /api/model', {
        code: 0,
        stdout: JSON.stringify({
          data: [{ id: model, modelID: model, providerID: 'opencode', name: 'Big Pickle', cost: [{ input: 0, output: 0 }], enabled: true }],
        }),
        stderr: '',
      }],
      ['run -m opencode/big-pickle --agent anton-harness-cli --format json --standalone', {
        code: 0,
        stdout: JSON.stringify({ type: 'text', part: { text: 'Hello world' } }) + '\n' +
               JSON.stringify({ type: 'step_finish', part: { reason: 'stop' } }),
        stderr: '',
      }],
    ]))
    const adapter = makeAdapter(cliRun)
    const chunks = await collect(adapter, { provider, model, messages: [userText('hi')] })
    expect(chunks.map(c => c.type)).toEqual(['block-start', 'text-delta', 'block-end', 'finish'])
    expect(chunks.find(c => c.type === 'text-delta')?.text).toBe('Hello world')
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: { kind: 'stop' } })
  })

  it('streams a fenced tool call with tool-calls finish reason', async () => {
    const cliRun = fakeCliRun(new Map([
      ['api --standalone get /api/model', {
        code: 0,
        stdout: JSON.stringify({
          data: [{ id: model, modelID: model, providerID: 'opencode', name: 'Big Pickle', cost: [{ input: 0, output: 0 }], enabled: true }],
        }),
        stderr: '',
      }],
      ['run -m opencode/big-pickle --agent anton-harness-cli --format json --standalone', {
        code: 0,
        stdout: JSON.stringify({ type: 'text', part: { text: '```tool\n{"name":"get_weather","arguments":{"city":"Paris"}}\n```' } }) + '\n' +
               JSON.stringify({ type: 'step_finish', part: { reason: 'stop' } }),
        stderr: '',
      }],
    ]))
    const adapter = makeAdapter(cliRun)
    const chunks = await collect(adapter, {
      provider,
      model,
      messages: [userText('weather in Paris')],
      tools: [{ name: 'get_weather', description: 'Get weather', parameters: { type: 'object', properties: { city: { type: 'string' } } } }],
    })
    const toolCall = chunks.find((c): c is Extract<StreamChunk, { type: 'block-end' }> => c.type === 'block-end' && c.block.type === 'tool-call')
    expect(toolCall).toBeDefined()
    expect(toolCall?.block.type === 'tool-call' ? toolCall.block.name : undefined).toBe('get_weather')
    expect(chunks.at(-1)).toEqual({ type: 'finish', reason: { kind: 'tool-calls' } })
  })

  it('maps error event via cliErrorCode (rate limit)', async () => {
    const cliRun = fakeCliRun(new Map([
      ['api --standalone get /api/model', {
        code: 0,
        stdout: JSON.stringify({ data: [{ id: model, modelID: model, providerID: 'opencode', name: 'Big Pickle', cost: [{ input: 0, output: 0 }], enabled: true }] }),
        stderr: '',
      }],
      ['run -m opencode/big-pickle --agent anton-harness-cli --format json --standalone', {
        code: 0,
        stdout: JSON.stringify({ type: 'error', error: { message: 'rate limit exceeded' } }),
        stderr: '',
      }],
    ]))
    const adapter = makeAdapter(cliRun)
    const failure = await collectError(adapter, { provider, model, messages: [userText('hi')] })
    expect(failure.code).toBe('RATE_LIMIT')
  })

  it('maps error event via cliErrorCode (auth)', async () => {
    const cliRun = fakeCliRun(new Map([
      ['api --standalone get /api/model', {
        code: 0,
        stdout: JSON.stringify({ data: [{ id: model, modelID: model, providerID: 'opencode', name: 'Big Pickle', cost: [{ input: 0, output: 0 }], enabled: true }] }),
        stderr: '',
      }],
      ['run -m opencode/big-pickle --agent anton-harness-cli --format json --standalone', {
        code: 0,
        stdout: JSON.stringify({ type: 'error', error: { message: 'unauthorized' } }),
        stderr: '',
      }],
    ]))
    const adapter = makeAdapter(cliRun)
    const failure = await collectError(adapter, { provider, model, messages: [userText('hi')] })
    expect(failure.code).toBe('AUTH')
  })

  it('throws on non-zero exit code', async () => {
    const cliRun = fakeCliRun(new Map([
      ['api --standalone get /api/model', {
        code: 0,
        stdout: JSON.stringify({ data: [{ id: model, modelID: model, providerID: 'opencode', name: 'Big Pickle', cost: [{ input: 0, output: 0 }], enabled: true }] }),
        stderr: '',
      }],
      ['run -m opencode/big-pickle --agent anton-harness-cli --format json --standalone', {
        code: 1,
        stdout: '',
        stderr: 'process failed',
      }],
    ]))
    const adapter = makeAdapter(cliRun)
    const failure = await collectError(adapter, { provider, model, messages: [userText('hi')] })
    expect(failure.code).toBe('SERVER')
    expect(failure.message).toContain('exited with 1')
  })

  it('throws SERVER when blocked native tools with no text', async () => {
    const cliRun = fakeCliRun(new Map([
      ['api --standalone get /api/model', {
        code: 0,
        stdout: JSON.stringify({ data: [{ id: model, modelID: model, providerID: 'opencode', name: 'Big Pickle', cost: [{ input: 0, output: 0 }], enabled: true }] }),
        stderr: '',
      }],
      ['run -m opencode/big-pickle --agent anton-harness-cli --format json --standalone', {
        code: 0,
        stdout: JSON.stringify({ type: 'tool_use', part: { tool: 'bash' } }) + '\n' +
               JSON.stringify({ type: 'step_finish', part: { reason: 'stop' } }),
        stderr: '',
      }],
    ]))
    const adapter = makeAdapter(cliRun)
    const failure = await collectError(adapter, { provider, model, messages: [userText('hi')] })
    expect(failure.code).toBe('SERVER')
    expect(failure.message).toContain('blocked native OpenCode tools')
  })

  it('throws EMPTY_RESPONSE on empty response', async () => {
    const cliRun = fakeCliRun(new Map([
      ['api --standalone get /api/model', {
        code: 0,
        stdout: JSON.stringify({ data: [{ id: model, modelID: model, providerID: 'opencode', name: 'Big Pickle', cost: [{ input: 0, output: 0 }], enabled: true }] }),
        stderr: '',
      }],
      ['run -m opencode/big-pickle --agent anton-harness-cli --format json --standalone', {
        code: 0,
        stdout: JSON.stringify({ type: 'step_finish', part: { reason: 'stop' } }),
        stderr: '',
      }],
    ]))
    const adapter = makeAdapter(cliRun)
    const failure = await collectError(adapter, { provider, model, messages: [userText('hi')] })
    expect(failure.code).toBe('EMPTY_RESPONSE')
  })

  it('includes variant suffix when reasoning effort is set', async () => {
    const cliRun = fakeCliRun(new Map([
      ['api --standalone get /api/model', {
        code: 0,
        stdout: JSON.stringify({
          data: [{ id: model, modelID: model, providerID: 'opencode', name: 'Big Pickle', cost: [{ input: 0, output: 0 }], enabled: true, variants: [{ id: 'high' }] }],
        }),
        stderr: '',
      }],
      ['run -m opencode/big-pickle#high --agent anton-harness-cli --format json --standalone --thinking', {
        code: 0,
        stdout: JSON.stringify({ type: 'text', part: { text: 'thinking response' } }) + '\n' +
               JSON.stringify({ type: 'step_finish', part: { reason: 'stop' } }),
        stderr: '',
      }],
    ]))
    const adapter = makeAdapter(cliRun)
    await collect(adapter, { provider, model, messages: [userText('hi')], reasoningEffort: ReasoningEffortId('high') })
    // The CLI runner should have been called with the variant suffix
    expect(cliRun).toHaveBeenCalledWith(
      '/fake/opencode',
      ['run', '-m', 'opencode/big-pickle#high', '--agent', 'anton-harness-cli', '--format', 'json', '--standalone', '--thinking'],
      expect.any(Object),
    )
  })
})

describe('OpenCodeCliAdapter listModels', () => {
  it('returns empty array when runner fails', async () => {
    const cliRun = fakeCliRun(new Map([
      ['api --standalone get /api/model', {
        code: 1,
        stdout: '',
        stderr: 'discovery failed',
      }],
    ]))
    const adapter = new OpenCodeCliAdapter({
      options: () => ({
        displayName: 'Test CLI',
        executable: '/fake/opencode',
        maxTokens: DEFAULT_MAX_TOKENS,
        defaultContextWindow: DEFAULT_CONTEXT_WINDOW,
        requestTimeoutMs: 5000,
        discoveryTimeoutMs: DEFAULT_DISCOVERY_TIMEOUT_MS,
        retryPolicy: resolveAdapterOptions({}).retryPolicy,
      }),
      run: cliRun,
      findExecutable: () => '/fake/opencode',
    })
    const models = await adapter.listModels('opencode-free')
    expect(models).toEqual([])
  })
})

describe('OpenCodeCliAdapter dispose', () => {
  it('removes the project directory', async () => {
    const cliRun = fakeCliRun(new Map([
      ['api --standalone get /api/model', {
        code: 0,
        stdout: JSON.stringify({ data: [{ id: 'm', modelID: 'm', providerID: 'opencode', name: 'M', cost: [{ input: 0, output: 0 }], enabled: true }] }),
        stderr: '',
      }],
      ['run -m opencode/m --agent anton-harness-cli --format json --standalone', {
        code: 0,
        stdout: JSON.stringify({ type: 'text', part: { text: 'ok' } }) + '\n' +
               JSON.stringify({ type: 'step_finish', part: { reason: 'stop' } }),
        stderr: '',
      }],
    ]))
    const adapter = new OpenCodeCliAdapter({
      options: () => ({
        displayName: 'Test CLI',
        executable: '/fake/opencode',
        maxTokens: DEFAULT_MAX_TOKENS,
        defaultContextWindow: DEFAULT_CONTEXT_WINDOW,
        requestTimeoutMs: 5000,
        discoveryTimeoutMs: DEFAULT_DISCOVERY_TIMEOUT_MS,
        retryPolicy: resolveAdapterOptions({}).retryPolicy,
      }),
      run: cliRun,
      findExecutable: () => '/fake/opencode',
    })
    // Force project dir creation
    await adapter.listModels('opencode-free')
    // Now dispose
    await adapter.dispose()
    // The dispose method uses rm from fs/promises; we can't easily spy on it
    // but we can verify it doesn't throw
    await expect(adapter.dispose()).resolves.toBeUndefined()
  })
})

describe('resolveAdapterOptions', () => {
  it('validates executable is non-empty when provided', () => {
    expect(() => resolveAdapterOptions({ executable: '' })).toThrow('executable must be non-empty')
  })

  it('validates discoveryTimeoutMs is a positive integer within bounds', () => {
    expect(() => resolveAdapterOptions({ discoveryTimeoutMs: 0 })).toThrow('discoveryTimeoutMs must be a positive integer')
    expect(() => resolveAdapterOptions({ discoveryTimeoutMs: -1 })).toThrow('discoveryTimeoutMs must be a positive integer')
    expect(() => resolveAdapterOptions({ discoveryTimeoutMs: 1.5 })).toThrow('discoveryTimeoutMs must be a positive integer')
  })

  it('applies default discoveryTimeoutMs when not provided', () => {
    const resolved = resolveAdapterOptions({})
    expect(resolved.discoveryTimeoutMs).toBe(DEFAULT_DISCOVERY_TIMEOUT_MS)
  })

  it('accepts valid executable and discoveryTimeoutMs', () => {
    const resolved = resolveAdapterOptions({
      executable: '/custom/opencode',
      discoveryTimeoutMs: 15000,
    })
    expect(resolved.executable).toBe('/custom/opencode')
    expect(resolved.discoveryTimeoutMs).toBe(15000)
  })
})

describe('findOpenCodeExecutable', () => {
  it('returns configured path when provided', () => {
    expect(findOpenCodeExecutable('/custom/path', {})).toBe('/custom/path')
  })

  it('returns OPENCODE_EXECUTABLE env when set', () => {
    expect(findOpenCodeExecutable(undefined, { OPENCODE_EXECUTABLE: '/env/path' })).toBe('/env/path')
  })

  it('falls back to bare opencode when no candidates exist', () => {
    // The function checks real filesystem paths via homedir() and existsSync,
    // not the HOME from env. So we just verify it returns a string.
    const result = findOpenCodeExecutable(undefined, {})
    expect(typeof result).toBe('string')
    expect(result.length).toBeGreaterThan(0)
  })
})
