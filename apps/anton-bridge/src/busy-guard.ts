/**
 * Harness restart guard. Restarting or stopping the Harness kills every turn,
 * subagent and background job running in any workspace, so the bridge asks the
 * Harness what is running first. Busy means wait (bounded, visible, cancellable);
 * `force` is the only way past running work.
 *
 * The report comes from the Harness route `GET /api/workspaces/active`
 * (`@deepseek-ai/dsh-api-workspace-controller`), authenticated with the same
 * launch token the browser uses.
 */

/** One active session in the Harness report. */
export interface BusySession {
  readonly sessionId: string
  readonly activity: readonly {
    readonly kind: string
    readonly items?: readonly { readonly id: string; readonly label?: string }[]
  }[]
}

/** What a Harness restart would kill, as the Harness reports it. */
export interface BusyReport {
  readonly busy: boolean
  readonly counts: Readonly<Record<string, number>>
  readonly workspaces: readonly {
    readonly id: string
    readonly title: string
    readonly path: string
    readonly sessions: readonly BusySession[]
  }[]
  readonly unattributed: readonly BusySession[]
}

/** Outcome of one attempt to learn what is running. */
export type BusyRead =
  | { readonly kind: 'report'; readonly report: BusyReport }
  /** No Harness process answers, so nothing runs. */
  | { readonly kind: 'not-running' }
  /** The running Harness predates the report route; it cannot say. */
  | { readonly kind: 'unsupported' }
  /** The Harness runs but its answer could not be read; running work cannot be ruled out. */
  | { readonly kind: 'unavailable'; readonly reason: string }

/**
 * Validate the Harness wire payload. The report crosses a process boundary,
 * so its shape is checked rather than trusted.
 * @param value - parsed JSON body.
 * @returns the report, or undefined for any other shape.
 */
export function parseBusyReport(value: unknown): BusyReport | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const { busy, counts, workspaces, unattributed } = value as Record<string, unknown>
  if (typeof busy !== 'boolean' || typeof counts !== 'object' || counts === null
    || !Array.isArray(workspaces) || !Array.isArray(unattributed)) return undefined
  return value as BusyReport
}

/**
 * One line naming what is running: counts by family, then where.
 * @param report - a busy report.
 * @returns for example `2 turns, 1 job in "api" (/work/api), "web"`.
 */
export function describeBusy(report: BusyReport): string {
  const plural: Record<string, string> = { turn: 'turn', subagent: 'subagent', job: 'job' }
  const counts = Object.entries(report.counts).map(([kind, count]) => `${count} ${plural[kind] ?? kind}${count === 1 ? '' : 's'}`)
  const where = report.workspaces.map(workspace => `"${workspace.title}"`)
  if (report.unattributed.length > 0) where.push('no workspace')
  return `${counts.join(', ') || 'work'} running${where.length === 0 ? '' : ` in ${where.join(', ')}`}`
}

/** Dependencies of {@link createBusyReader}; `fetch` is replaceable for tests. */
export interface BusyReaderDeps {
  readonly harnessUrl: string
  /** The running Harness's launch token, when the bridge captured it. */
  readonly launchToken: () => string | undefined
  /** Whether a Harness answers HTTP at all. */
  readonly running: () => Promise<boolean>
  readonly fetch?: typeof fetch
  readonly timeoutMs?: number
}

/**
 * Build the reader that asks the Harness what is running. It mints a browser
 * session cookie from the launch token once per token and reuses it.
 * @param deps - Harness address, token, and liveness probe.
 * @returns a function answering one read; `caller` names the asking session.
 */
export function createBusyReader(deps: BusyReaderDeps): (caller?: string) => Promise<BusyRead> {
  const request = deps.fetch ?? fetch
  const timeoutMs = deps.timeoutMs ?? 10_000
  const cache: { session?: { readonly token: string; readonly cookie: string } } = {}

  async function authenticate(token: string): Promise<string | undefined> {
    const response = await request(`${deps.harnessUrl}/?token=${encodeURIComponent(token)}`, {
      redirect: 'manual', signal: AbortSignal.timeout(timeoutMs),
    })
    return response.headers.getSetCookie().map(line => line.split(';', 1)[0]).find(pair => pair.includes('='))
  }

  async function ask(cookie: string, caller: string | undefined): Promise<Response> {
    const query = caller === undefined ? '' : `?caller=${encodeURIComponent(caller)}`
    return await request(`${deps.harnessUrl}/api/workspaces/active${query}`, {
      headers: { cookie }, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs),
    })
  }

  return async (caller) => {
    if (!(await deps.running())) return { kind: 'not-running' }
    const token = deps.launchToken()
    if (token === undefined) return { kind: 'unavailable', reason: 'the bridge did not start this Harness, so it holds no launch token' }
    try {
      if (cache.session?.token !== token) {
        const cookie = await authenticate(token)
        if (cookie === undefined) return { kind: 'unavailable', reason: 'the Harness refused the launch token' }
        cache.session = { token, cookie }
      }
      let response = await ask(cache.session.cookie, caller)
      if (response.status === 401) {
        // The Harness process changed under the cached cookie; mint another once.
        const cookie = await authenticate(token)
        if (cookie === undefined) return { kind: 'unavailable', reason: 'the Harness refused the launch token' }
        cache.session = { token, cookie }
        response = await ask(cookie, caller)
      }
      if (response.status === 404) return { kind: 'unsupported' }
      if (!response.ok) return { kind: 'unavailable', reason: `the Harness answered HTTP ${response.status}` }
      const report = parseBusyReport(await response.json())
      return report === undefined ? { kind: 'unavailable', reason: 'the Harness busy report had an unexpected shape' } : { kind: 'report', report }
    } catch (error) {
      return { kind: 'unavailable', reason: error instanceof Error ? error.message : String(error) }
    }
  }
}

/** A Harness change the bridge guards. */
export type HarnessChange = 'restart' | 'stop' | 'context-endpoint'

/** A change queued behind running work. */
export interface PendingChange {
  readonly action: HarnessChange
  /** Epoch milliseconds the change was queued. */
  readonly since: number
  /** Epoch milliseconds after which the bridge gives up and drops the change. */
  readonly deadline: number
  /** Latest answer to what it is waiting on. */
  readonly waitingOn: string
  readonly report: BusyReport
}

/** How the latest queued change ended. */
export interface ChangeOutcome {
  readonly action: HarnessChange
  /** `done`: it ran; `gave-up`: the wait expired with work still running; `failed`: it ran and failed; `cancelled`: dropped. */
  readonly outcome: 'done' | 'gave-up' | 'failed' | 'cancelled'
  /** Epoch milliseconds the change ended. */
  readonly at: number
  readonly detail?: string
}

/** How the caller wants running work handled. */
export interface GateOptions {
  /** Proceed even though work is running. */
  readonly force?: boolean
  /** How long to wait for running work, in milliseconds; 0 refuses instead of waiting. */
  readonly waitMs: number
  /** The asking session: its own turn does not block the change. */
  readonly caller?: string
}

/** Default for how long a restart or stop waits behind running work. */
export const DEFAULT_CHANGE_WAIT_MS = 10 * 60_000
/** Ceiling a caller may ask for. */
export const MAX_CHANGE_WAIT_MS = 60 * 60_000

/**
 * Read how the caller wants running work handled from the request query:
 * `force=true` proceeds over it, `waitMs=<n>` bounds the wait (0 refuses
 * instead of waiting), `caller=<sessionId>` names the asking session so its
 * own turn does not block the change.
 * @param query - the request's query parameters.
 * @returns gate options with the default wait applied; a malformed `waitMs` falls back to the default.
 */
export function parseGateOptions(query: URLSearchParams): GateOptions {
  const force = query.get('force')
  const requested = Number(query.get('waitMs') ?? DEFAULT_CHANGE_WAIT_MS)
  const waitMs = Number.isFinite(requested) && requested >= 0 ? Math.min(requested, MAX_CHANGE_WAIT_MS) : DEFAULT_CHANGE_WAIT_MS
  const caller = query.get('caller')
  return { force: force === 'true' || force === '1', waitMs, ...caller === null || caller === '' ? {} : { caller } }
}

/** What the gate did with a request. */
export type GateResult<T> =
  | { readonly kind: 'ran'; readonly value: T }
  | { readonly kind: 'waiting'; readonly pending: PendingChange }
  | { readonly kind: 'refused'; readonly reason: 'busy' | 'unavailable'; readonly detail: string; readonly report?: BusyReport }

/** Dependencies of {@link HarnessChangeGate}. */
export interface GateDeps {
  readonly read: (caller?: string) => Promise<BusyRead>
  readonly pollMs: number
  readonly log: (message: string) => void
  /** Surface an outcome the user would otherwise miss, such as giving up. */
  readonly notify: (title: string, body: string) => void
  readonly now?: () => number
  readonly sleep?: (ms: number) => Promise<void>
}

interface Slot {
  readonly id: number
  readonly caller: string | undefined
  pending: PendingChange
  cancelled: boolean
}

/**
 * Runs a Harness change at once when nothing runs, otherwise queues it
 * behind running work. One change may wait at a time; a newer request
 * replaces it, and {@link cancel} drops it.
 */
export class HarnessChangeGate {
  private slot: Slot | undefined
  private last: ChangeOutcome | undefined
  private nextId = 1

  /** @param deps - report reader, polling interval, and sinks. */
  constructor(private readonly deps: GateDeps) {}

  /** @returns the change waiting behind running work, if any. */
  pending(): PendingChange | undefined {
    return this.slot?.pending
  }

  /** @returns how the most recent queued change ended; changes that ran at once leave no entry. */
  lastOutcome(): ChangeOutcome | undefined {
    return this.last
  }

  /**
   * Drop the waiting change.
   * @returns whether one was waiting.
   */
  cancel(): boolean {
    if (this.slot === undefined) return false
    this.slot.cancelled = true
    this.deps.log(`harness ${this.slot.pending.action} cancelled while waiting`)
    this.last = { action: this.slot.pending.action, outcome: 'cancelled', at: this.now() }
    this.slot = undefined
    return true
  }

  /**
   * Run `run` now, queue it behind running work, or refuse it.
   * @param action - which change this is, for visibility.
   * @param run - the change; invoked at most once.
   * @param options - force, wait budget, and the asking session.
   * @returns what happened; `waiting` means `run` fires later by itself.
   */
  async request<T>(action: HarnessChange, run: () => Promise<T>, options: GateOptions): Promise<GateResult<T>> {
    if (options.force === true) {
      this.cancel()
      return { kind: 'ran', value: await run() }
    }
    const read = await this.deps.read(options.caller)
    if (read.kind === 'unavailable') {
      return { kind: 'refused', reason: 'unavailable', detail: `cannot tell whether work is running (${read.reason}); retry, or pass force to proceed anyway` }
    }
    if (read.kind === 'unsupported') this.deps.log(`harness ${action}: the running Harness cannot report running work; proceeding`)
    if (read.kind !== 'report' || !read.report.busy) return { kind: 'ran', value: await run() }
    if (options.waitMs <= 0) {
      return { kind: 'refused', reason: 'busy', detail: describeBusy(read.report), report: read.report }
    }
    this.cancel()
    const now = this.now()
    const slot: Slot = {
      id: this.nextId++,
      caller: options.caller,
      cancelled: false,
      pending: { action, since: now, deadline: now + options.waitMs, waitingOn: describeBusy(read.report), report: read.report },
    }
    this.slot = slot
    this.deps.log(`harness ${action} waiting: ${slot.pending.waitingOn}`)
    void this.wait(slot, run)
    return { kind: 'waiting', pending: slot.pending }
  }

  private now(): number {
    return (this.deps.now ?? Date.now)()
  }

  private async wait<T>(slot: Slot, run: () => Promise<T>): Promise<void> {
    const sleep = this.deps.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)))
    const { action } = slot.pending
    // Read through a function: the flag changes while this loop is suspended.
    const cancelled = (): boolean => slot.cancelled
    while (!cancelled()) {
      if (this.now() >= slot.pending.deadline) {
        const detail = `still ${slot.pending.waitingOn}; not restarting. Retry later or force it.`
        this.deps.log(`harness ${action} gave up: ${detail}`)
        this.deps.notify(`Anton ${action} not done`, detail)
        this.last = { action, outcome: 'gave-up', at: this.now(), detail }
        if (this.slot === slot) this.slot = undefined
        return
      }
      await sleep(this.deps.pollMs)
      if (cancelled()) return
      const read = await this.deps.read(slot.caller)
      // An unreadable answer is transient while waiting; only the deadline ends the wait.
      if (read.kind === 'unavailable') continue
      if (read.kind === 'report' && read.report.busy) {
        slot.pending = { ...slot.pending, waitingOn: describeBusy(read.report), report: read.report }
        continue
      }
      if (this.slot === slot) this.slot = undefined
      this.deps.log(`harness ${action} proceeding after ${String(Math.round((this.now() - slot.pending.since) / 1000))}s: nothing is running`)
      try {
        await run()
        this.last = { action, outcome: 'done', at: this.now() }
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        this.deps.log(`harness ${action} failed after waiting: ${detail}`)
        this.deps.notify(`Anton ${action} failed`, detail)
        this.last = { action, outcome: 'failed', at: this.now(), detail }
      }
      return
    }
  }
}
