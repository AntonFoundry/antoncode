/** Fake engine HTTP transport: no real network, no real keys. */
import type { FetchLike } from '../src/engine.ts'

export const FAKE_KEY = 'ctx_test-only-fake-key'
export const FAKE_ENDPOINT = 'http://127.0.0.1:18099'

export interface FakeOptions {
  readonly whoami?: Record<string, unknown>
  readonly status?: number
  readonly bodies?: Readonly<Record<string, unknown>>
  readonly delayMs?: number
}

/** Build a bounded fetch fake that records every request. */
export function fakeEngine(options: FakeOptions = {}): {
  fetch: FetchLike
  requests: { url: string; method: string; headers: Record<string, string> }[]
} {
  const requests: { url: string; method: string; headers: Record<string, string> }[] = []
  const fetch: FetchLike = async (url, init) => {
    requests.push({ url, method: init.method, headers: init.headers })
    if (options.delayMs !== undefined) await new Promise(resolve => setTimeout(resolve, options.delayMs))
    if (options.status !== undefined && options.status !== 200) {
      return { status: options.status, body: responseBody({ error: 'denied' }) }
    }
    const path = url.slice(FAKE_ENDPOINT.length)
    const body = path === '/auth/whoami'
      ? options.whoami ?? { status: 'ok', id: 'key_test', scope: 'read', scopes: ['read'] }
      : options.bodies?.[path] ?? defaultBody(path)
    return { status: 200, body: responseBody(body) }
  }
  return { fetch, requests }
}

function responseBody(value: unknown): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(JSON.stringify(value))
  return new ReadableStream({
    start(controller) { controller.enqueue(bytes); controller.close() },
  })
}

function defaultBody(path: string): Record<string, unknown> {
  if (path.startsWith('/context/query')) {
    return {
      status: 'success', intent: 'broad',
      evidence: [{ entity_id: 'e1', entity_type: 'finding', summary: 'a memory' }],
      context_manifest: { manifest_id: 'm1', token_estimate: 12, zones: [] },
    }
  }
  if (path.startsWith('/zones/digest')) return { zones: { findings: [{ type: 'note', text: 'a note' }] } }
  if (path.includes('/manifest')) return { zones: [{ zone_id: 'findings', entries: [], omitted_entries: 0 }] }
  if (path === '/health') return { engine: 'c0ntext-go', vector: 'up', reranker: 'up', channels: { embedder: { provider: 'local-onnx' } } }
  return {}
}

/** Standard environment pointing at the fake, never at the live engine. */
export const FAKE_ENV: Record<string, string> = {
  C0NTEXT_ENDPOINT: FAKE_ENDPOINT,
  C0NTEXT_API_KEY: FAKE_KEY,
  C0NTEXT_PROJECT: 'c0ntext',
}
