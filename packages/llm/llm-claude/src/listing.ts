/**
 * Live model listing for the Anthropic upstream.
 *
 * Claude Code ships a bundled catalog, and the Anthropic API-key route reads
 * the same one. Both are build artifacts: the vendor publishes and retires
 * models independently of any release here, so a catalog captured at package
 * time silently omits models the account can already use.
 *
 * The listing endpoint speaks the same protocol for both kinds of credential,
 * which is what lets one shared list answer the subscription route and the
 * API-key route at once. The two differ only in request identity: an API key
 * travels as `x-api-key`, while a Claude Code subscription session travels as
 * `Authorization: Bearer` with the OAuth beta and the CLI app marker the
 * Messages endpoint already requires (see `claude-oauth.ts`). Sending the
 * wrong shape for a token reports an authentication failure as "no models",
 * so the caller names which credential it resolved rather than guessing.
 *
 * @module dsh-llm-claude/listing
 */

import { LlmError, type LlmCatalogModel, type ModelModality } from '@deepseek-ai/dsh-llm'

/** Anthropic's model-listing endpoint, relative to the API origin. */
export const ANTHROPIC_MODELS_PATH = '/v1/models'

/** Stable API version every Anthropic request declares. */
const ANTHROPIC_VERSION = '2023-06-01'

/** OAuth beta that marks a Claude Code subscription session. */
const OAUTH_BETA = 'oauth-2025-04-20'

/** Largest page requested; the public endpoint caps and pages above it. */
const ANTHROPIC_MODEL_LIMIT = 1000

/** Endpoint replies larger than this are refused rather than parsed. */
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024

/** How the caller's credential must be presented for this upstream. */
export type AnthropicCredentialKind =
  /** An Anthropic console API key, sent as `x-api-key`. */
  | 'api-key'
  /** A Claude Code subscription session, sent as an OAuth bearer. */
  | 'subscription'

/** Inputs of one listing request. */
export interface AnthropicListingOptions {
  /** API origin, e.g. `https://api.anthropic.com`. */
  readonly baseURL: string
  /** Credential value to present. */
  readonly credential: string
  /** Which identity `credential` carries. */
  readonly kind: AnthropicCredentialKind
}

/** Model ids Anthropic publishes that are not chat models a caller can select. */
function isListableId(id: string): boolean {
  // The endpoint lists embedding and other non-chat ids alongside chat models;
  // offering one in a picker produces a request the model route cannot serve.
  return !id.includes('embedding')
}

/** Read one string field of an untrusted reply object. */
function stringField(value: Record<string, unknown>, key: string): string | undefined {
  const field = value[key]
  return typeof field === 'string' && field.length > 0 ? field : undefined
}

/** Read one positive integer field of an untrusted reply object. */
function positiveInteger(value: Record<string, unknown>, key: string): number | undefined {
  const field = value[key]
  return typeof field === 'number' && Number.isSafeInteger(field) && field > 0 ? field : undefined
}

/** Accepted modalities a listing entry declares, when it declares any. */
function modalitiesOf(value: Record<string, unknown>): readonly ModelModality[] | undefined {
  const declared = value.input_modalities ?? value.inputModalities
  if (!Array.isArray(declared)) return undefined
  const modalities: ModelModality[] = []
  for (const entry of declared) {
    // Anthropic names these 'text', 'image', 'pdf' and similar. Only the
    // modalities this harness models are adopted; an unknown name is dropped
    // rather than narrowing to it, because a wrong negative capability is
    // worse than an undeclared one.
    if (entry === 'text' || entry === 'image' || entry === 'audio' || entry === 'video') modalities.push(entry)
  }
  return modalities.length === 0 ? undefined : modalities
}

/**
 * Read Anthropic's model listing into catalog entries.
 * @param payload - parsed reply body; every field is treated as untrusted.
 * @param url - endpoint that produced the reply, for diagnostics.
 * @returns listed models in endpoint order, chat models only.
 * @throws LlmError when the reply is not the documented shape.
 */
export function parseAnthropicModels(payload: unknown, url: string): LlmCatalogModel[] {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    throw new LlmError(`${url} answered a body that is not a JSON object`, 'DISCOVERY_FAILED')
  }
  const body = payload as Record<string, unknown>
  const entries = body.data
  if (!Array.isArray(entries)) {
    throw new LlmError(`${url} answered a body without a model list`, 'DISCOVERY_FAILED')
  }
  const models = new Map<string, LlmCatalogModel>()
  for (const entry of entries) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue
    const value = entry as Record<string, unknown>
    const id = stringField(value, 'id')
    if (id === undefined || !isListableId(id) || models.has(id)) continue
    const name = stringField(value, 'display_name') ?? stringField(value, 'name')
    const contextWindow = positiveInteger(value, 'context_window') ?? positiveInteger(value, 'contextWindow')
    const maxTokens = positiveInteger(value, 'max_tokens') ?? positiveInteger(value, 'maxTokens')
    const inputModalities = modalitiesOf(value)
    models.set(id, {
      id,
      ...name === undefined ? {} : { name },
      ...contextWindow === undefined ? {} : { contextWindow },
      ...maxTokens === undefined ? {} : { maxTokens },
      ...inputModalities === undefined ? {} : { inputModalities },
    })
  }
  return [...models.values()]
}

/** Request headers for one credential kind. */
function listingHeaders(options: AnthropicListingOptions): Headers {
  const headers = new Headers({ accept: 'application/json', 'anthropic-version': ANTHROPIC_VERSION })
  if (options.kind === 'subscription') {
    // Exactly the identity a Claude Code subscription turn sends; without the
    // beta the endpoint refuses the subscription token as invalid.
    headers.set('authorization', `Bearer ${options.credential}`)
    headers.set('anthropic-beta', OAUTH_BETA)
    headers.set('x-app', 'cli')
  } else {
    headers.set('x-api-key', options.credential)
  }
  return headers
}

/**
 * Read the bounded reply body, refusing one that outgrows the ceiling.
 * @param response - endpoint reply.
 * @param url - endpoint that produced it, for diagnostics.
 * @returns the body text.
 * @throws LlmError when the body exceeds {@link MAX_RESPONSE_BYTES}.
 */
async function readBounded(response: Response, url: string): Promise<string> {
  const oversized = (): LlmError =>
    new LlmError(`${url} answered with more than ${MAX_RESPONSE_BYTES} bytes`, 'DISCOVERY_FAILED')
  const declared = Number(response.headers.get('content-length') ?? Number.NaN)
  if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
    await response.body?.cancel()
    throw oversized()
  }
  const reader = response.body?.getReader()
  if (reader === undefined) return ''
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > MAX_RESPONSE_BYTES) {
      await reader.cancel()
      throw oversized()
    }
    chunks.push(value)
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(merged)
}

/**
 * Interrogate Anthropic's `/v1/models` for the models this credential can use.
 * @param options - origin, credential, and which identity it carries.
 * @param signal - cancellation; settling promptly after it aborts is required.
 * @returns listed chat models in endpoint order.
 * @throws LlmError when the request fails or the reply is not the documented shape.
 */
export async function fetchAnthropicModels(
  options: AnthropicListingOptions,
  signal: AbortSignal,
): Promise<readonly LlmCatalogModel[]> {
  const root = options.baseURL.endsWith('/v1') ? options.baseURL.slice(0, -3) : options.baseURL
  const url = `${root}${ANTHROPIC_MODELS_PATH}?limit=${String(ANTHROPIC_MODEL_LIMIT)}`
  let response: Response
  try {
    response = await fetch(url, { method: 'GET', headers: listingHeaders(options), signal })
  } catch (error: unknown) {
    if (signal.aborted) throw new LlmError('model listing aborted by caller', 'ABORTED', { cause: error })
    throw new LlmError(`could not reach ${url}`, 'DISCOVERY_FAILED', { cause: error })
  }
  if (!response.ok) {
    throw new LlmError(
      `${url} answered ${response.status}`
      + (response.status === 401 || response.status === 403 ? '; the stored credential was refused' : ''),
      'DISCOVERY_FAILED',
    )
  }
  const text = await readBounded(response, url)
  let payload: unknown
  try {
    payload = JSON.parse(text)
  } catch {
    throw new LlmError(`${url} answered a body that is not JSON`, 'DISCOVERY_FAILED')
  }
  return parseAnthropicModels(payload, url)
}
