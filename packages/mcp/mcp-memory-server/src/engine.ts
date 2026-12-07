/**
 * Bounded, read-only HTTP client for the local c0ntext engine.
 *
 * Every response is capped before parsing, treated as untrusted wire input,
 * and validated into a small shape. The key is only ever sent as X-API-Key.
 * @module @deepseek-ai/dsh-mcp-memory-server/engine
 */

import type { Config, Whoami } from './config.ts'
import { ServerConfigError } from './config.ts'

/** Maximum bytes read from any one engine response. */
export const MAX_RESPONSE_BYTES = 64 * 1024
/** Per-request network timeout. */
export const REQUEST_TIMEOUT_MS = 10_000

/** A parsed, bounded engine response. */
export interface EngineResult {
  readonly status: number
  readonly json: Record<string, unknown>
  readonly truncated: boolean
}

/** Miss status from a bounded fetch, without exposing the response body. */
export class EngineError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message)
    this.name = 'EngineError'
  }
}

/** Transport seam so tests can supply a fake HTTP engine. */
export type FetchLike = (url: string, init: {
  readonly method: string
  readonly headers: Record<string, string>
  readonly body?: string | undefined
  readonly signal: AbortSignal
  readonly redirect: 'error'
}) => Promise<{
  readonly status: number
  readonly body: ReadableStream<Uint8Array> | null
}>

/** Default transport: never follows redirects. */
const defaultFetch: FetchLike = async (url, init) => {
  const response = await fetch(url, {
    method: init.method, headers: init.headers,
    ...(init.body === undefined ? {} : { body: init.body }),
    signal: init.signal, redirect: 'error',
  })
  return { status: response.status, body: response.body }
}

/** Engine HTTP operations used by the MCP tools. */
export interface EngineClient {
  whoami(): Promise<Whoami>
  query(input: {
    readonly query: string
    readonly zones?: readonly string[] | undefined
    readonly time?: Record<string, unknown> | undefined
  }): Promise<Record<string, unknown>>
  digest(project: string, session: string): Promise<Record<string, unknown>>
  manifest(project: string, session: string): Promise<Record<string, unknown>>
  health(): Promise<Record<string, unknown>>
}

/**
 * Build a client bound to one validated configuration.
 * @param config - validated read-only configuration.
 * @param transport - engine HTTP transport, injectable for tests.
 * @returns operations for reading the configured engine.
 */
export function createEngineClient(config: Config, transport: FetchLike = defaultFetch): EngineClient {
  const request = async (path: string, init: {
    readonly method: 'GET' | 'POST'
    readonly body?: unknown
  } = { method: 'GET' }): Promise<EngineResult> => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
    try {
      const response = await transport(`${config.endpoint}${path}`, {
        method: init.method,
        headers: {
          'x-api-key': config.apiKey,
          ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
        signal: controller.signal,
        redirect: 'error',
      })
      const bytes = await readBounded(response.body)
      if (response.status === 401) throw new EngineError('engine rejected the key (401)', 401)
      if (response.status === 403) throw new EngineError('key is not allowed for this resource (403)', 403)
      if (response.status === 429) throw new EngineError('engine is rate limiting requests (429)', 429)
      if (response.status < 200 || response.status >= 300) {
        throw new EngineError(`engine returned HTTP ${String(response.status)}`, response.status)
      }
      let parsed: unknown
      try { parsed = JSON.parse(new TextDecoder().decode(bytes.body)) } catch {
        throw new EngineError('engine returned invalid JSON')
      }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new EngineError('engine returned a non-object JSON value')
      }
      return { status: response.status, json: parsed as Record<string, unknown>, truncated: bytes.truncated }
    } catch (error) {
      if (error instanceof EngineError || error instanceof ServerConfigError) throw error
      const message = error instanceof Error && error.name === 'TimeoutError' ? 'engine request timed out' : 'engine request failed'
      throw new EngineError(message)
    } finally {
      clearTimeout(timer)
    }
  }

  return {
    async whoami() {
      const { json } = await request('/auth/whoami')
      return json as Whoami
    },
    async query({ query, zones, time }) {
      const { json } = await request('/context/query', {
        method: 'POST',
        body: {
          project_id: config.project,
          session_id: `mcp-${Date.now()}`,
          user_message: query.slice(0, 4000),
          limits: { fast: true, max_results: 5, token_budget: 1200 },
          ...(zones === undefined ? {} : { zones }),
          ...(time === undefined ? {} : { time }),
        },
      })
      return json
    },
    async digest(project, session) {
      const { json } = await request(`/zones/digest?project_id=${encodeURIComponent(project)}&session_id=${encodeURIComponent(session)}`)
      return json
    },
    async manifest(project, session) {
      const { json } = await request(`/projects/${encodeURIComponent(project)}/sessions/${encodeURIComponent(session)}/manifest`)
      return json
    },
    async health() {
      const { json } = await request('/health')
      return json
    },
  }
}

/** Read at most MAX_RESPONSE_BYTES+1 so callers can detect truncation. */
async function readBounded(stream: ReadableStream<Uint8Array> | null): Promise<{ body: Uint8Array; truncated: boolean }> {
  if (stream === null) return { body: new Uint8Array(), truncated: false }
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > MAX_RESPONSE_BYTES) {
        await reader.cancel().catch(() => {})
        return { body: concat(chunks, MAX_RESPONSE_BYTES), truncated: true }
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  return { body: concat(chunks, total), truncated: false }
}

function concat(chunks: readonly Uint8Array[], total: number): Uint8Array {
  const result = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    const size = Math.min(chunk.byteLength, total - offset)
    if (size <= 0) break
    result.set(chunk.subarray(0, size), offset)
    offset += size
  }
  return result
}
