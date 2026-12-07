/**
 * Environment-only configuration and least-privilege verification.
 *
 * The server refuses to start unless the engine confirms, through
 * `GET /auth/whoami`, that the supplied key carries `read` scope and no other.
 * @module @deepseek-ai/dsh-mcp-memory-server/config
 */

/** Configuration error that never carries the key value. */
export class ServerConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ServerConfigError'
  }
}

/** Resolved, already-validated configuration. */
export interface Config {
  readonly endpoint: string
  readonly apiKey: string
  readonly project: string
  readonly allowedProjects: readonly string[] | undefined
}

/** Facts returned by the engine's /auth/whoami endpoint. */
export interface Whoami {
  readonly status?: unknown
  readonly id?: unknown
  readonly key_kind?: unknown
  readonly label?: unknown
  readonly scope?: unknown
  readonly scopes?: unknown
  readonly projects?: unknown
}

const ENV_KEYS = ['C0NTEXT_ENDPOINT', 'C0NTEXT_API_KEY', 'C0NTEXT_PROJECT', 'C0NTEXT_ALLOWED_PROJECTS'] as const

/**
 * Read configuration from the environment.
 * @param env - environment snapshot, injectable for tests.
 * @returns validated configuration.
 * @throws ServerConfigError when a required value is missing or malformed.
 */
export function resolveConfig(env: Readonly<Record<string, string | undefined>> = process.env): Config {
  const key = env.C0NTEXT_API_KEY?.trim() ?? ''
  if (key === '') throw new ServerConfigError('C0NTEXT_API_KEY is required: create a read-scoped key in Anton Memory settings')
  const rawEndpoint = env.C0NTEXT_ENDPOINT?.trim() || 'http://127.0.0.1:8090'
  const endpoint = normalizeLoopbackEndpoint(rawEndpoint)
  const project = (env.C0NTEXT_PROJECT?.trim() || 'c0ntext')
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(project)) throw new ServerConfigError('C0NTEXT_PROJECT must be a simple identifier')
  const rawAllowed = env.C0NTEXT_ALLOWED_PROJECTS?.trim()
  const allowedProjects = rawAllowed === undefined || rawAllowed === ''
    ? undefined
    : rawAllowed.split(',').map(value => value.trim()).filter(Boolean)
  if (allowedProjects !== undefined && allowedProjects.length === 0) {
    throw new ServerConfigError('C0NTEXT_ALLOWED_PROJECTS must contain at least one project id')
  }
  return { endpoint, apiKey: key, project, allowedProjects }
}

/** Only loopback http(s) endpoints are permitted; no credentials in the URL. */
function normalizeLoopbackEndpoint(raw: string): string {
  let url: URL
  try { url = new URL(raw) } catch { throw new ServerConfigError('C0NTEXT_ENDPOINT must be an absolute http(s) URL') }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ServerConfigError('C0NTEXT_ENDPOINT must use http or https')
  }
  if (url.username !== '' || url.password !== '') {
    throw new ServerConfigError('C0NTEXT_ENDPOINT must not embed credentials')
  }
  const host = url.hostname.toLowerCase()
  if (host !== '127.0.0.1' && host !== 'localhost' && host !== '[::1]' && host !== '::1') {
    throw new ServerConfigError('C0NTEXT_ENDPOINT must point at a loopback address')
  }
  url.pathname = url.pathname.replace(/\/$/, '')
  url.search = ''
  url.hash = ''
  return url.href.replace(/\/$/, '')
}

/**
 * Enforce least privilege using the engine’s own report.
 * @param whoami - identity and scopes reported by the engine.
 * @param allowedProjects - optional upper bound on the key’s reported project list.
 * @throws ServerConfigError for any broader scope or project mismatch.
 */
export function assertReadOnly(whoami: Whoami, allowedProjects: readonly string[] | undefined): void {
  const scopes = whoami.scopes
  if (!Array.isArray(scopes) || scopes.some(scope => typeof scope !== 'string')) {
    throw new ServerConfigError('engine /auth/whoami did not report a valid scope list')
  }
  const list = scopes as string[]
  if (list.length === 0 || list.some(scope => scope !== 'read')) {
    throw new ServerConfigError('key must have read scope only (no write or admin)')
  }
  const projects = whoami.projects
  if (projects !== undefined && projects !== null) {
    if (!Array.isArray(projects) || projects.some(p => typeof p !== 'string')) {
      throw new ServerConfigError('engine /auth/whoami reported an invalid project allow-list')
    }
    const engineProjects = projects as string[]
    if (allowedProjects !== undefined && engineProjects.some(p => !allowedProjects.includes(p))) {
      throw new ServerConfigError('key allows projects outside C0NTEXT_ALLOWED_PROJECTS')
    }
  }
}

/** Names of the environment variables this server reads (no values). */
export const CONFIG_ENV_NAMES: readonly string[] = ENV_KEYS
