import { afterEach, describe, expect, it, vi } from 'vitest'
import { LlmError } from '@deepseek-ai/dsh-llm'
import {
  ANTHROPIC_MODELS_PATH,
  fetchAnthropicModels,
  parseAnthropicModels,
} from '../src/listing.ts'

afterEach(() => { vi.unstubAllGlobals() })

const reply = (body: unknown, init: ResponseInit = {}): Response =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' }, ...init })

describe('Anthropic model listing request identity', () => {
  const run = async (kind: 'api-key' | 'subscription'): Promise<{ url: string; headers: Headers }> => {
    const fetch = vi.fn(async () => reply({ data: [{ id: 'claude-opus-5', display_name: 'Opus 5' }] }))
    vi.stubGlobal('fetch', fetch)
    await fetchAnthropicModels(
      { baseURL: 'https://api.anthropic.com', credential: 'credential-value', kind },
      new AbortController().signal,
    )
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit]
    return { url, headers: new Headers(init.headers) }
  }

  it('asks the documented endpoint once', async () => {
    const { url } = await run('api-key')
    expect(url.startsWith(`https://api.anthropic.com${ANTHROPIC_MODELS_PATH}?limit=`)).toBe(true)
  })

  it('sends an API key as x-api-key and never as a bearer', async () => {
    const { headers } = await run('api-key')
    expect(headers.get('x-api-key')).toBe('credential-value')
    expect(headers.get('authorization')).toBeNull()
    expect(headers.get('anthropic-version')).toBe('2023-06-01')
  })

  it('sends a subscription session with the Claude Code identity its turns use', async () => {
    const { headers } = await run('subscription')
    // Without the beta the endpoint refuses a subscription token as invalid,
    // which would report an auth failure as "this account has no models".
    expect(headers.get('authorization')).toBe('Bearer credential-value')
    expect(headers.get('anthropic-beta')).toBe('oauth-2025-04-20')
    expect(headers.get('x-app')).toBe('cli')
    expect(headers.get('x-api-key')).toBeNull()
  })

  it('normalizes an /v1 base URL instead of doubling the version segment', async () => {
    const fetch = vi.fn(async () => reply({ data: [] }))
    vi.stubGlobal('fetch', fetch)
    // An empty listing is a readable reply; the refresher is what treats an
    // empty catalog as a failed refresh.
    expect(await fetchAnthropicModels(
      { baseURL: 'https://api.anthropic.com/v1', credential: 'k', kind: 'api-key' },
      new AbortController().signal,
    )).toEqual([])
    expect((fetch.mock.calls[0] as unknown as [string])[0]).toContain('/v1/models?limit=')
    expect((fetch.mock.calls[0] as unknown as [string])[0]).not.toContain('/v1/v1/')
  })

  it('reports an authentication refusal as a credential problem', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 401 })))
    await expect(fetchAnthropicModels(
      { baseURL: 'https://api.anthropic.com', credential: 'k', kind: 'subscription' },
      new AbortController().signal,
    )).rejects.toThrow(/401; the stored credential was refused/)
  })

  it('surfaces caller cancellation as ABORTED, not as a provider failure', async () => {
    const controller = new AbortController()
    vi.stubGlobal('fetch', vi.fn(async () => {
      controller.abort()
      throw new DOMException('aborted', 'AbortError')
    }))
    await expect(fetchAnthropicModels(
      { baseURL: 'https://api.anthropic.com', credential: 'k', kind: 'api-key' },
      controller.signal,
    )).rejects.toMatchObject({ code: 'ABORTED' })
  })
})

describe('Anthropic listing reply validation', () => {
  const url = 'https://api.anthropic.com/v1/models'

  it('adopts only the fields the reply actually discloses', () => {
    const models = parseAnthropicModels({
      data: [
        {
          id: 'claude-opus-5',
          display_name: 'Claude Opus 5',
          context_window: 400_000,
          input_modalities: ['text', 'image'],
        },
        { id: 'claude-haiku-5-5' },
      ],
    }, url)
    expect(models).toEqual([
      {
        id: 'claude-opus-5',
        name: 'Claude Opus 5',
        contextWindow: 400_000,
        inputModalities: ['text', 'image'],
      },
      // Nothing invented for the entry that disclosed only an id.
      { id: 'claude-haiku-5-5' },
    ])
  })

  it('drops non-chat ids and duplicate ids so a picker cannot offer an unservable route', () => {
    const models = parseAnthropicModels({
      data: [
        { id: 'claude-opus-5' },
        { id: 'claude-opus-5' },
        { id: 'claude-embedding-1' },
        { id: 42 },
        null,
      ],
    }, url)
    expect(models.map(model => model.id)).toEqual(['claude-opus-5'])
  })

  it('ignores an unknown modality rather than narrowing capability to it', () => {
    const [model] = parseAnthropicModels({ data: [{ id: 'x', input_modalities: ['text', 'quantum'] }] }, url)
    expect(model?.inputModalities).toEqual(['text'])
  })

  it.each([
    ['a non-object body', [1, 2, 3]],
    ['a body without a model list', { models: [] }],
    ['a null body', null],
  ])('refuses %s', (_label, body) => {
    expect(() => parseAnthropicModels(body, url)).toThrow(LlmError)
  })

  it('refuses a reply larger than the ceiling rather than parsing it', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => reply({ data: [] }, {
      headers: { 'content-length': String(5 * 1024 * 1024) },
    })))
    await expect(fetchAnthropicModels(
      { baseURL: 'https://api.anthropic.com', credential: 'k', kind: 'api-key' },
      new AbortController().signal,
    )).rejects.toThrow(/more than/)
  })

  it('refuses a body that is not JSON', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('not json', { status: 200 })))
    await expect(fetchAnthropicModels(
      { baseURL: 'https://api.anthropic.com', credential: 'k', kind: 'api-key' },
      new AbortController().signal,
    )).rejects.toThrow(/not JSON/)
  })
})
