import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import LlmRuntime, { BlockAssembler } from '@deepseek-ai/dsh-llm'
import type { FinishReason } from '@deepseek-ai/dsh-llm'
import * as LlmCodex from '@deepseek-ai/dsh-llm-codex'


const cleanups: Array<() => Promise<void>> = []
const servers: Server[] = []

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!()
  await Promise.all(servers.splice(0).map(server => new Promise(resolve => server.close(resolve))))
  vi.unstubAllEnvs()
})

async function home(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-codex-dynamic-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  return dir
}

/** A Codex home holding a usable login: a non-JWT access token never expires locally. */
async function codexHome(dir: string, refreshToken = ''): Promise<string> {
  const homeDir = join(dir, 'codex-home')
  await mkdir(homeDir, { recursive: true })
  await writeFile(
    join(homeDir, 'auth.json'),
    JSON.stringify({ tokens: { access_token: 'fake-access', refresh_token: refreshToken, account_id: 'acct-1' } }),
    { mode: 0o600 },
  )
  return homeDir
}

/** Real dynamic composition mirroring the shipped bundle: the plugin mounts with no profile. */
async function boot(_dir: string, config: LlmCodex.Config): Promise<Context> {
  const ctx = new Context()
  cleanups.push(async () => {
    await ctx.fiber.dispose()
  })
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(LlmCodex, config)
  return ctx
}

interface RecordedRequest {
  path: string
  authorization: string | undefined
  accountId: string | undefined
  originator: string | undefined
}

/** A minimal complete Responses-protocol text generation. */
const HELLO_EVENTS = [
  JSON.stringify({ type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'msg-1', role: 'assistant' } }),
  JSON.stringify({ type: 'response.content_part.added', item_id: 'msg-1', part: { type: 'output_text' } }),
  JSON.stringify({ type: 'response.output_text.delta', item_id: 'msg-1', delta: 'hello' }),
  JSON.stringify({ type: 'response.completed', response: { id: 'resp-1', status: 'completed', usage: { input_tokens: 3, output_tokens: 1 } } }),
]

/** Codex backend stand-in: records each request, answers the one scripted generation. */
async function codexServer(
  options: {
    expireFirst?: boolean
    events?: readonly string[]
    httpError?: { status: number; code?: string; type?: string; message?: string }
  } = {},
): Promise<{ url: string; requests: RecordedRequest[] }> {
  const requests: RecordedRequest[] = []
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    let body = ''
    request.on('data', (chunk: Buffer) => { body += chunk.toString('utf8') })
    request.on('end', () => {
      requests.push({
        path: request.url ?? '',
        authorization: request.headers.authorization,
        accountId: request.headers['chatgpt-account-id'] as string | undefined,
        originator: request.headers.originator as string | undefined,
      })
      if (options.expireFirst === true && requests.length === 1) {
        response.writeHead(401, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ error: { code: 'token_expired', message: 'expired' } }))
        return
      }
      if (options.httpError !== undefined) {
        response.writeHead(options.httpError.status, {
          'content-type': 'application/json', 'retry-after': '2', 'x-request-id': 'req-classification',
        })
        response.end(JSON.stringify({ error: { message: 'opaque provider failure', ...options.httpError } }))
        return
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      for (const event of options.events ?? HELLO_EVENTS) response.write(`data: ${event}\n\n`)
      response.end()
    })
  })
  servers.push(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('no port')
  return { url: `http://127.0.0.1:${address.port}`, requests }
}

/** Drive `ctx.llm.stream()` for the codex route and concatenate its text deltas. */
async function streamText(ctx: Context, model: string): Promise<string> {
  let text = ''
  for await (const chunk of ctx.llm.stream({ provider: 'codex', model, messages: [] })) {
    if (chunk.type === 'text-delta') text += chunk.text
  }
  return text
}

/** Drive `ctx.llm.stream()` to its finish reason (adapter failures arrive as error finishes). */
async function streamFinish(ctx: Context, model: string): Promise<FinishReason> {
  const assembler = new BlockAssembler()
  for await (const chunk of ctx.llm.stream({ provider: 'codex', model, messages: [] })) assembler.push(chunk)
  return assembler.finish
}

describe('resolveAdapterOptions', () => {
  it('resolves profile fields over the section defaults', () => {
    const config: LlmCodex.Config = {
      codexHome: '/shared/codex',
      baseURL: 'https://shared.example/codex/',
      providers: { codex: { codexHome: '/route/codex', displayName: 'Work Codex' } },
    }
    const resolved = LlmCodex.resolveAdapterOptions(config, 'codex')
    expect(resolved.codexHome).toBe('/route/codex')
    expect(resolved.displayName).toBe('Work Codex')
    expect(resolved.baseURL).toBe('https://shared.example/codex')
  })

  it('falls back to the public endpoint and default label without any configuration', () => {
    vi.stubEnv('CODEX_HOME', '/nonexistent-codex-home')
    const resolved = LlmCodex.resolveAdapterOptions({}, 'codex')
    expect(resolved.baseURL).toBe(LlmCodex.PUBLIC_BASE_URL)
    expect(resolved.displayName).toBe('OpenAI Codex')
    expect(resolved.codexHome).toBe('/nonexistent-codex-home')
  })

  it('rejects empty per-route overrides at resolution', () => {
    expect(() => LlmCodex.resolveAdapterOptions({ providers: { codex: { baseURL: '' } } }, 'codex'))
      .toThrow('llm-codex: provider "codex" has an empty baseURL')
    expect(() => LlmCodex.resolveAdapterOptions({ providers: { codex: { displayName: '' } } }, 'codex'))
      .toThrow('llm-codex: provider "codex" has an empty displayName')
  })

  it('refuses routes this adapter does not serve', () => {
    expect(() => { LlmCodex.assertServiceable({ providers: { 'codex-eu': {} } }) })
      .toThrow('llm-codex: provider route "codex-eu" is not served by this adapter; the only route is "codex"')
  })
})

describe('request-level dynamic profile', () => {
  it.each([
    [429, 'insufficient_quota', 'QUOTA'],
    [429, 'billing_not_active', 'QUOTA'],
    [429, 'usage_limit_reached', 'QUOTA'],
    [503, 'overloaded_error', 'OVERLOADED'],
    [503, 'server_overloaded', 'OVERLOADED'],
    [404, 'model_unavailable', 'MODEL_UNAVAILABLE'],
    [404, 'model_not_found', 'MODEL_UNAVAILABLE'],
    [429, 'rate_limit_exceeded', 'RATE_LIMIT'],
    [401, 'model_unavailable', 'AUTH'],
    [403, 'insufficient_quota', 'AUTH'],
    [400, 'context_length_exceeded', 'CONTEXT_WINDOW_EXCEEDED'],
    [400, 'invalid_request_error', 'INVALID_REQUEST'],
    [503, 'unknown_error', 'SERVER'],
  ])('normalizes HTTP %i / %s with transport facts', async (status, code, expected) => {
    const dir = await home()
    const codexDir = await codexHome(dir)
    const server = await codexServer({ httpError: { status, code } })
    const ctx = await boot(dir, { providers: { codex: { codexHome: codexDir, baseURL: server.url } } })
    expect(await streamFinish(ctx, 'gpt-5.6-luna')).toEqual({
      kind: 'error', failure: {
        code: expected, message: 'opaque provider failure', status,
        providerRetryAfterMs: 2000, requestId: 'req-classification',
      },
    })
    expect(server.requests).toHaveLength(1)
  })

  it.each([
    [404, 'model_not_found', 'invalid_request_error', 'MODEL_UNAVAILABLE'],
    [503, undefined, 'overloaded_error', 'OVERLOADED'],
    [404, undefined, 'model_unavailable', 'MODEL_UNAVAILABLE'],
    [400, undefined, 'invalid_request_error', 'INVALID_REQUEST'],
    [400, 'invalid_api_key', 'model_unavailable', 'AUTH'],
    [400, 'invalid_request_error', 'model_unavailable', 'INVALID_REQUEST'],
    [400, 'model_unavailable', 'authentication_error', 'AUTH'],
    [400, 'model_unavailable', 'context_length_exceeded', 'CONTEXT_WINDOW_EXCEEDED'],
    [403, 'model_not_found', 'invalid_request_error', 'AUTH'],
  ])('prioritizes HTTP %i structured code %s over type %s as %s', async (status, code, type, expected) => {
    const dir = await home()
    const codexDir = await codexHome(dir)
    const server = await codexServer({ httpError: { status, ...code === undefined ? {} : { code }, type } })
    const ctx = await boot(dir, { providers: { codex: { codexHome: codexDir, baseURL: server.url } } })
    expect(await streamFinish(ctx, 'gpt-5.6-luna')).toMatchObject({ kind: 'error', failure: { code: expected } })
  })

  it.each([
    ['insufficient_quota', 'QUOTA'],
    ['billing_not_active', 'QUOTA'],
    ['usage_limit_reached', 'QUOTA'],
    ['overloaded_error', 'OVERLOADED'],
    ['model_unavailable', 'MODEL_UNAVAILABLE'],
    ['authentication_error', 'AUTH'],
    ['context_length_exceeded', 'CONTEXT_WINDOW_EXCEEDED'],
    ['invalid_request_error', 'INVALID_REQUEST'],
  ])('normalizes SSE %s through the runtime as %s', async (code, expected) => {
    const dir = await home()
    const codexDir = await codexHome(dir)
    const server = await codexServer({ events: [JSON.stringify({
      type: 'response.failed', response: { id: 'r', status: 'failed', error: { code, message: 'opaque provider failure' } },
    })] })
    const ctx = await boot(dir, { providers: { codex: { codexHome: codexDir, baseURL: server.url } } })
    expect(await streamFinish(ctx, 'gpt-5.6-luna')).toEqual({
      kind: 'error', failure: { code: expected, message: 'opaque provider failure' },
    })
    expect(server.requests).toHaveLength(1)
  })

  it('retains context overflow diagnostics inside a generic invalid-request wrapper', async () => {
    const dir = await home()
    const codexDir = await codexHome(dir)
    const server = await codexServer({ httpError: {
      status: 400, type: 'invalid_request_error', message: 'maximum context length exceeded',
    } })
    const ctx = await boot(dir, { providers: { codex: { codexHome: codexDir, baseURL: server.url } } })
    expect(await streamFinish(ctx, 'gpt-5.6-luna')).toMatchObject({
      kind: 'error', failure: { code: 'CONTEXT_WINDOW_EXCEEDED' },
    })
  })

  it('mounts bare and dormant, with the declared route addressed inside the providers dict', async () => {
    const dir = await home()
    const ctx = await boot(dir, {})

    expect(ctx.llm.listProviders()).toEqual([])
    // Dormant ≠ invisible: the declared route keeps its settings address so
    // configuration surfaces can offer it before any profile exists.
    expect(ctx.llm.listConfigurableProviders()).toEqual([
      { provider: 'codex', displayName: 'OpenAI Codex', settingsNs: 'llm-codex', settingsPath: ['providers', 'codex'] },
    ])
  })

  it('registers the route when config supplies its profile and streams through it', async () => {
    const dir = await home()
    const codexDir = await codexHome(dir)
    const server = await codexServer()
    // Settings are Config-derived: an edit reloads the entry, so supplying the
    // profile as config is the path a settings edit takes.
    const ctx = await boot(dir, { providers: { codex: { codexHome: codexDir, baseURL: server.url } } })

    expect(ctx.llm.listProviders()).toEqual([{ id: 'codex', name: 'OpenAI Codex' }])

    // The shipped GPT-5.6 catalog keeps model-specific effort levels visible
    // even before the Codex CLI has populated models_cache.json.
    await expect(ctx.llm.resolveModelInfo('codex', 'gpt-5.6-luna')).resolves.toMatchObject({
      reasoning: {
        efforts: [
          { id: 'low' },
          { id: 'medium' },
          { id: 'high' },
          { id: 'xhigh' },
          { id: 'max' },
        ],
        defaultEffort: 'medium',
      },
    })

    expect(await streamText(ctx, 'gpt-5.5')).toBe('hello')
    expect(server.requests[0]?.path).toBe('/responses')
    expect(server.requests[0]?.authorization).toBe('Bearer fake-access')
    expect(server.requests[0]?.accountId).toBe('acct-1')
    expect(server.requests[0]?.originator).toBe('opencode')
  })

  it('assembles separate tool calls from Responses SSE with execution call ids', async () => {
    const dir = await home()
    const codexDir = await codexHome(dir)
    const calls = [
      { name: 'subagent', arguments: '{"description":"Inspect schema","prompt":"Trace tool dispatch"}' },
      { name: 'ripwire_locate', arguments: '{"task":"sent chat message more actions menu delete message truncate conversation","path":"/repo"}' },
    ]
    const events = calls.flatMap((call, index) => [
      { type: 'response.output_item.added', output_index: index, item: { type: 'function_call', id: `fc-${index}`, call_id: `call-${index}`, name: call.name } },
      { type: 'response.function_call_arguments.delta', output_index: index, item_id: `fc-${index}`, delta: call.arguments.slice(0, 7) },
      { type: 'response.function_call_arguments.delta', output_index: index, item_id: `fc-${index}`, delta: call.arguments.slice(7) },
      { type: 'response.function_call_arguments.done', output_index: index, item_id: `fc-${index}`, arguments: call.arguments },
    ])
    const server = await codexServer({ events: [
      ...events.map(event => JSON.stringify(event)),
      JSON.stringify({ type: 'response.completed', response: { id: 'resp-1', status: 'completed' } }),
    ] })
    const ctx = await boot(dir, { providers: { codex: { codexHome: codexDir, baseURL: server.url } } })
    const assembler = new BlockAssembler()
    for await (const chunk of ctx.llm.stream({ provider: 'codex', model: 'gpt-5.5', messages: [] })) assembler.push(chunk)
    expect(assembler.finish).toEqual({ kind: 'tool-calls' })
    expect(assembler.blocks()).toEqual(calls.map((call, index) => ({ type: 'tool-call', id: `call-${index}`, ...call })))
  })

  it('uses discovered context capacity for cached models without a configured override', async () => {
    const dir = await home()
    const codexDir = await codexHome(dir)
    await writeFile(join(codexDir, 'models_cache.json'), JSON.stringify({
      models: [{ slug: 'private-small-model', display_name: 'Private Small', context_window: 128_000 }],
    }))
    const ctx = await boot(dir, { providers: { codex: { codexHome: codexDir } } })
    await expect(ctx.llm.resolveModelInfo('codex', 'private-small-model')).resolves.toMatchObject({
      id: 'private-small-model',
      context: { contextWindow: 128_000 },
    })
  })

  it('lists cached models in account order before configured fallback entries', async () => {
    const dir = await home()
    const codexDir = await codexHome(dir)
    await writeFile(join(codexDir, 'models_cache.json'), JSON.stringify({
      models: [
        { slug: 'gpt-6.2-sol', display_name: 'GPT-6.2 Sol', context_window: 500_000 },
        { slug: 'gpt-5.6-sol', display_name: 'GPT-5.6 Sol', context_window: 272_000 },
      ],
    }))
    const ctx = await boot(dir, {
      providers: { codex: { codexHome: codexDir } },
      models: [
        { id: 'gpt-5.6-sol', name: 'Configured name', contextWindow: 300_000 },
        { id: 'custom-model', name: 'Custom model' },
      ],
    })

    expect((await ctx.llm.listModels('codex')).map(model => model.id))
      .toEqual(['gpt-6.2-sol', 'gpt-5.6-sol', 'custom-model'])
    await expect(ctx.llm.resolveModelInfo('codex', 'gpt-5.6-sol')).resolves.toMatchObject({
      name: 'Configured name', context: { contextWindow: 300_000 },
    })
  })

  it('notifies catalog consumers after the Codex cache changes and withdraws the source on unload', async () => {
    const dir = await home()
    const codexDir = await codexHome(dir)
    const cachePath = join(codexDir, 'models_cache.json')
    await writeFile(cachePath, JSON.stringify({ models: [{ slug: 'gpt-6.1-sol' }] }))
    const ctx = new Context()
    cleanups.push(() => ctx.fiber.dispose())
    await ctx.plugin(LlmRuntime, { catalogInitialDelayMs: 300_000 })
    const plugin = await ctx.plugin(LlmCodex, { providers: { codex: { codexHome: codexDir } } })
    const changed: string[] = []
    ctx.on('llm/models-updated', (provider) => { changed.push(provider) })

    await ctx.llm.refreshModelCatalogs()
    expect(changed).toEqual(['codex'])
    await writeFile(cachePath, JSON.stringify({ models: [{ slug: 'gpt-6.2-sol' }] }))
    await ctx.llm.refreshModelCatalogs()
    expect(changed).toEqual(['codex', 'codex'])
    expect((await ctx.llm.listModels('codex'))[0]?.id).toBe('gpt-6.2-sol')
    await ctx.llm.refreshModelCatalogs()
    expect(changed).toHaveLength(2)

    await plugin.dispose()
    expect(ctx.llm.catalog('codex').catalog).toBeUndefined()
    expect(ctx.llm.listProviders()).toEqual([])
  })

  it('refreshes once when the Codex backend rejects the cached token as expired', async () => {
    const dir = await home()
    const codexDir = await codexHome(dir, 'refresh-1')
    const server = await codexServer({ expireFirst: true })
    const realFetch = globalThis.fetch
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const requestUrl = input instanceof URL ? input.href : typeof input === 'string' ? input : input.url
      if (requestUrl.startsWith('https://auth.openai.com/')) {
        return new Response(JSON.stringify({ access_token: 'fresh-access', refresh_token: 'refresh-2' }), { status: 200 })
      }
      return realFetch(input, init)
    })
    const ctx = await boot(dir, { providers: { codex: { codexHome: codexDir, baseURL: server.url } } })
    expect(await streamText(ctx, 'gpt-5.5')).toBe('hello')
    expect(server.requests.map(request => request.authorization)).toEqual([
      'Bearer fake-access',
      'Bearer fresh-access',
    ])
  })

  it('fails per request with MISSING_CREDENTIAL naming the profile codexHome when no login exists', async () => {
    const dir = await home()
    const emptyHome = join(dir, 'no-login')
    const ctx = await boot(dir, { providers: { codex: { codexHome: emptyHome } } })
    expect(ctx.llm.listProviders()).toEqual([{ id: 'codex', name: 'OpenAI Codex' }])

    const finish = await streamFinish(ctx, 'gpt-5.5')
    expect(finish.kind).toBe('error')
    if (finish.kind !== 'error') return
    expect(finish.failure.code).toBe('MISSING_CREDENTIAL')
    expect(finish.failure.message).toContain(`No OpenAI Codex login found at ${join(emptyHome, 'auth.json')}`)
  })

})
