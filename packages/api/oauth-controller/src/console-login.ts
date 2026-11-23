/** Console device-flow login: the same protocol the `@opencode/console` CLI speaks. */
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { OpencodeLoginView } from './types.ts'

/** Console origin the plugin and CLI sign in against. */
const CONSOLE_SERVER = 'https://opencode.ai/console'
/** Device-flow client id Console issues for its own CLI; the plugin shares it. */
const DEVICE_CLIENT_ID = 'opencode-console-cli'
/** Grant Console's device token endpoint answers pending polls with. */
const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code'
/** Fallback poll interval when the code response omits one. */
const DEFAULT_INTERVAL_MS = 5000
/** Extra delay a `slow_down` response adds, per the device-flow RFC. */
const SLOW_DOWN_MS = 5000

/** The device-flow error codes the CLI names for the member. */
const DEVICE_ERRORS: Record<string, string> = {
  access_denied: 'The sign-in was denied in the browser',
  expired_token: 'The code expired before it was approved. Start the sign-in again',
}

/** One pending Console login the flow tracks. */
interface PendingLogin {
  loginId: string
  deviceCode: string
  userCode: string
  verificationUri: string
  intervalMs: number
  /** Epoch ms after which the device code expires unapproved. */
  expiresAt: number
  /** Earliest epoch ms the next token poll may run (server-side pacing). */
  nextPollAt: number
  /** Terminal view once denied, expired, cancelled, or done. */
  settled?: OpencodeLoginView
}

/** `POST /auth/device/code` response. */
interface DeviceCodeResponse {
  device_code: string
  user_code: string
  verification_uri: string
  verification_uri_complete: string
  expires_in: number
  interval?: number
}

/** `POST /auth/device/token` response: a token set or an error code. */
interface DeviceTokenResponse {
  access_token?: string
  refresh_token?: string
  expires_in?: number
  org_id?: string
  error?: string
}

/** `GET /api/user` response. */
interface ConsoleUser {
  id: string
  email?: string
}

/** `GET /api/orgs` entry. */
interface ConsoleOrg {
  id: string
  name: string
}

/** The credential document the plugin and CLI store under `credential.json`. */
interface ConsoleCredential {
  type: 'oauth'
  server: string
  access: string
  refresh: string
  expires: number
  accountID: string
  email?: string
  orgID?: string
  orgName?: string
}

/** Console data and cache directories, mirroring the plugin's XDG derivation. */
function consoleDirs(): { data: string; cache: string } {
  const home = homedir()
  const data = process.env.XDG_DATA_HOME ?? join(home, '.local', 'share')
  const cache = process.env.XDG_CACHE_HOME ?? join(home, '.cache')
  return { data: join(data, 'opencode-console'), cache: join(cache, 'opencode-console') }
}

/**
 * Store the signed-in credential and drop the plugin's config cache so its
 * next sync re-reads it. The staging file lives beside the target so the
 * rename cannot cross a filesystem.
 */
function persistCredential(credential: ConsoleCredential): void {
  const { data, cache } = consoleDirs()
  mkdirSync(data, { recursive: true, mode: 0o700 })
  const target = join(data, 'credential.json')
  const staging = `${target}.${randomUUID()}.tmp`
  try {
    writeFileSync(staging, JSON.stringify(credential), { mode: 0o600, flag: 'wx' })
    renameSync(staging, target)
  } catch (error) {
    rmSync(staging, { force: true })
    throw error
  }
  rmSync(join(cache, 'config.json'), { force: true })
}

/**
 * Run Console's device-flow sign-in: the browser approves, the flow trades the
 * device code for tokens, and the resulting credential lands in the same
 * `credential.json` the `@opencode/console` CLI writes, so the vendored
 * Console plugin picks it up on its next sync. Token material never leaves
 * the Host: views carry progress and outcome only.
 */
export class OpencodeConsoleLoginFlow {
  private readonly fetchImpl: typeof fetch
  private readonly now: () => number
  private readonly server: string
  private readonly logins = new Map<string, PendingLogin>()

  constructor(deps: { fetchImpl?: typeof fetch; now?: () => number; server?: string } = {}) {
    this.fetchImpl = deps.fetchImpl ?? fetch
    this.now = deps.now ?? Date.now
    this.server = deps.server ?? CONSOLE_SERVER
  }

  /**
   * Begin one device-flow sign-in.
   * @returns the pending login with its user code and verification link.
   */
  async start(): Promise<OpencodeLoginView> {
    const response = await this.fetchImpl(`${this.server}/auth/device/code`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ client_id: DEVICE_CLIENT_ID, supports_org_scope: true }),
      redirect: 'manual',
    })
    if (!response.ok) {
      throw new Error(`The Console sign-in could not start (${String(response.status)})`)
    }
    const code = await response.json() as DeviceCodeResponse
    const origin = new URL(this.server).origin
    // Console answers with page-relative paths; the member approves wherever
    // the resolved link points, so it must be the Console the code came from.
    const complete = new URL(code.verification_uri_complete, `${this.server}/`)
    const plain = new URL(code.verification_uri, `${this.server}/`)
    if (complete.origin !== origin || plain.origin !== origin) {
      throw new Error(`Console sent a sign-in link to another site (${code.verification_uri_complete}), so the sign-in stopped`)
    }
    const intervalMs = code.interval === undefined ? DEFAULT_INTERVAL_MS : code.interval * 1000
    const at = this.now()
    const login: PendingLogin = {
      loginId: randomUUID(),
      deviceCode: code.device_code,
      userCode: code.user_code,
      verificationUri: complete.href,
      intervalMs,
      expiresAt: at + code.expires_in * 1000,
      nextPollAt: at + intervalMs,
    }
    this.logins.set(login.loginId, login)
    return this.viewOf(login)
  }

  /**
   * Read one login's progress, polling the token endpoint when the code's own
   * pacing allows. Unknown ids report `undefined`, which the Remote surfaces
   * as a removed login.
   * @param loginId - login returned by {@link start}.
   * @returns the login's current view, or undefined when it is gone.
   */
  async status(loginId: string): Promise<OpencodeLoginView | undefined> {
    const login = this.logins.get(loginId)
    if (login === undefined) return undefined
    if (login.settled !== undefined) return login.settled
    if (this.now() >= login.expiresAt) {
      login.settled = { loginId, status: 'expired' }
      return login.settled
    }
    if (this.now() < login.nextPollAt) return this.viewOf(login)
    login.nextPollAt = this.now() + login.intervalMs
    const next = await this.poll(login)
    // Only a terminal outcome freezes the login; a pending poll reschedules.
    if (next.status !== 'pending') login.settled = next
    return next
  }

  /**
   * Abandon one login (idempotent for terminal states).
   * @param loginId - login returned by {@link start}.
   * @returns the terminal view, or undefined when the login is gone.
   */
  cancel(loginId: string): OpencodeLoginView | undefined {
    const login = this.logins.get(loginId)
    if (login === undefined) return undefined
    login.settled ??= { loginId, status: 'cancelled' }
    return login.settled
  }

  /** One token poll: pending responses reschedule, terminal ones settle. */
  private async poll(login: PendingLogin): Promise<OpencodeLoginView> {
    const response = await this.fetchImpl(`${this.server}/auth/device/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        grant_type: DEVICE_GRANT,
        device_code: login.deviceCode,
        client_id: DEVICE_CLIENT_ID,
      }),
      redirect: 'manual',
    })
    const body = await response.json() as DeviceTokenResponse
    if (body.access_token !== undefined) return this.settle(login, body)
    switch (body.error) {
      case 'authorization_pending': return this.viewOf(login)
      case 'slow_down':
        login.intervalMs += SLOW_DOWN_MS
        login.nextPollAt = this.now() + login.intervalMs
        return this.viewOf(login)
      case 'expired_token':
      case 'access_denied': {
        const message = DEVICE_ERRORS[body.error] ?? `The Console refused the sign-in (${body.error})`
        return {
          loginId: login.loginId,
          status: body.error === 'access_denied' ? 'denied' : 'expired',
          error: message,
        }
      }
      default:
        return {
          loginId: login.loginId,
          status: 'denied',
          error: body.error === undefined
            ? `The Console refused the sign-in (${String(response.status)})`
            : `The Console refused the sign-in (${body.error})`,
        }
    }
  }

  /** Trade the approved token set for account facts and persist the credential. */
  private async settle(login: PendingLogin, token: DeviceTokenResponse): Promise<OpencodeLoginView> {
    const headers = { authorization: `Bearer ${token.access_token}`, accept: 'application/json' }
    const [user, orgs] = await Promise.all([
      this.fetchImpl(`${this.server}/api/user`, { headers }),
      this.fetchImpl(`${this.server}/api/orgs`, { headers }),
    ])
    if (!user.ok || !orgs.ok) {
      throw new Error(`The Console sign-in could not read the account (${String(user.status)}/${String(orgs.status)})`)
    }
    const account = await user.json() as ConsoleUser
    const orgList = await orgs.json() as ConsoleOrg[]
    const org = token.org_id === undefined || token.org_id === null
      ? undefined
      : orgList.find(entry => entry.id === token.org_id)
    if (token.org_id != null && org === undefined) {
      return { loginId: login.loginId, status: 'denied', error: `The workspace ${token.org_id} wasn't found after signing in` }
    }
    const at = this.now()
    persistCredential({
      type: 'oauth',
      server: this.server,
      access: token.access_token ?? '',
      refresh: token.refresh_token ?? '',
      expires: at + (token.expires_in ?? 0) * 1000,
      accountID: account.id,
      ...account.email === undefined ? {} : { email: account.email },
      ...org === undefined ? {} : { orgID: org.id, orgName: org.name },
    })
    this.logins.delete(login.loginId)
    return { loginId: login.loginId, status: 'done' }
  }

  /** The token-free view of one pending login. */
  private viewOf(login: PendingLogin): OpencodeLoginView {
    return {
      loginId: login.loginId,
      status: 'pending',
      userCode: login.userCode,
      verificationUri: login.verificationUri,
      intervalSeconds: Math.round(login.intervalMs / 1000),
      expiresInSeconds: Math.max(0, Math.round((login.expiresAt - this.now()) / 1000)),
    }
  }
}
