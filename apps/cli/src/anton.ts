/**
 * `anton <action>`: control the local Anton app's harness through its
 * bridge API — the safe alternative to quit/kill/relaunch shell chains. A
 * restart here reloads the harness tree the bridge serves while the app
 * itself stays up; no boot of any profile happens in this process.
 *
 * `stop` and `restart` never kill running work: when turns, subagents or
 * background jobs run in any workspace the bridge queues the change and
 * runs it once they finish. This command waits for that, printing what it
 * waits on, until `--wait` seconds pass; `--force` proceeds immediately.
 * @module @deepseek-ai/dsh/anton
 */

/** Loopback bridge base URL, matching the app's default bridge port. */
function bridgeBaseUrl(): string {
  const port = Number(process.env.ANTON_BRIDGE_PORT ?? 3742)
  return `http://127.0.0.1:${port}`
}

/** How `stop` and `restart` treat running work. */
export interface AntonOptions {
  /** Proceed even though work is running. */
  readonly force?: boolean
  /** Seconds to wait for running work; 0 refuses instead of waiting. Omitted keeps the bridge default (600). */
  readonly waitSeconds?: number
}

/** Replaceable edges, so the wait loop is testable without a bridge. */
export interface AntonDeps {
  readonly fetch?: typeof fetch
  readonly sleep?: (ms: number) => Promise<void>
  readonly out?: (line: string) => void
  readonly err?: (line: string) => void
  /** Register a Ctrl-C handler; returns its remover. */
  readonly onInterrupt?: (handler: () => void) => () => void
  readonly pollMs?: number
}

/** The slice of the bridge's `/bridge/api/status` and `202` bodies this command reads while waiting. */
interface WaitStatus {
  readonly pending_change?: { readonly action: string; readonly deadline: number; readonly waitingOn: string } | null
  readonly last_change?: { readonly action: string; readonly outcome: string; readonly detail?: string } | null
}

type Action = 'status' | 'start' | 'stop' | 'restart'

/** Parse a bridge JSON body for the fields above; anything else reads as no information. */
function parseWaitStatus(text: string): WaitStatus {
  try {
    const parsed: unknown = JSON.parse(text)
    return typeof parsed === 'object' && parsed !== null ? parsed : {}
  } catch {
    return {}
  }
}

/**
 * Run one Anton bridge control action and print the resulting status.
 * @param action - status reads; start/stop/restart are bridge lifecycle calls.
 * @param options - `stop`/`restart` handling of running work.
 * @param deps - replaceable fetch, clock, and output.
 * @returns the process exit code.
 */
export async function runAnton(action: Action, options: AntonOptions = {}, deps: AntonDeps = {}): Promise<number> {
  const request = deps.fetch ?? fetch
  const out = deps.out ?? ((line: string) => { console.log(line) })
  const err = deps.err ?? ((line: string) => { console.error(line) })
  const query = new URLSearchParams()
  if (action === 'stop' || action === 'restart') {
    if (options.force === true) query.set('force', 'true')
    if (options.waitSeconds !== undefined) query.set('waitMs', String(Math.round(options.waitSeconds * 1000)))
  }
  const suffix = query.size === 0 ? '' : `?${query.toString()}`
  const url = action === 'status'
    ? `${bridgeBaseUrl()}/bridge/api/status`
    : `${bridgeBaseUrl()}/bridge/api/harness/${action}${suffix}`
  let response: Response
  try {
    // Restart includes stop, child exit, socket release, and a fresh boot.
    // The bridge's readiness window is 30 seconds, so the CLI must outlive
    // that window or it can report a timeout while the restart is still running.
    const timeoutMs = action === 'restart' || action === 'start' ? 60_000 : 20_000
    response = await request(url, {
      method: action === 'status' ? 'GET' : 'POST',
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    err(`anton: bridge not reachable at ${bridgeBaseUrl()} (${reason}). Is the Anton app running?`)
    return 1
  }
  const body = await response.text()
  if (response.status === 202) return await waitForPending(action, parseWaitStatus(body), { request, out, err, deps })
  if (response.status === 409 && (action === 'stop' || action === 'restart')) {
    err(refusal(action, body))
    return 1
  }
  if (!response.ok) {
    err(`anton: ${action} failed with HTTP ${String(response.status)}\n${body.slice(0, 2000)}`)
    return 1
  }
  out(body)
  return 0
}

/** The refusal text: what runs, and the two ways to proceed. */
function refusal(action: string, body: string): string {
  let detail = body.slice(0, 500)
  try {
    const parsed = JSON.parse(body) as { detail?: unknown }
    if (typeof parsed.detail === 'string') detail = parsed.detail
  } catch {
    // A non-JSON refusal is printed verbatim above.
  }
  return `anton: ${action} not done: ${detail}\n`
    + `  wait for it:    anton ${action} --wait <seconds>\n`
    + `  proceed anyway: anton ${action} --force   (kills the running work)`
}

interface WaitContext {
  readonly request: typeof fetch
  readonly out: (line: string) => void
  readonly err: (line: string) => void
  readonly deps: AntonDeps
}

/**
 * Follow a change the bridge queued behind running work until it ran, gave
 * up, failed, or was cancelled. Ctrl-C drops the queued change: this command
 * asked for it, so ending it ends the request.
 * @param action - the queued action.
 * @param queued - the bridge's `202` body.
 * @param context - fetch and output.
 * @returns the exit code: 0 when the change ran.
 */
async function waitForPending(action: Action, queued: WaitStatus, context: WaitContext): Promise<number> {
  const { request, out, err, deps } = context
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)))
  const pollMs = deps.pollMs ?? 3000
  const interrupt = { requested: false }
  const removeInterrupt = (deps.onInterrupt ?? ((handler: () => void) => {
    process.once('SIGINT', handler)
    return () => { process.off('SIGINT', handler) }
  }))(() => { interrupt.requested = true })
  let announced = ''
  const announce = (status: WaitStatus): void => {
    const pending = status.pending_change
    if (pending === null || pending === undefined || pending.waitingOn === announced) return
    announced = pending.waitingOn
    const left = Math.max(0, Math.round((pending.deadline - Date.now()) / 1000))
    out(`anton: ${action} waiting: ${pending.waitingOn} (gives up in ${String(left)}s; Ctrl-C cancels, --force proceeds now)`)
  }
  try {
    announce(queued)
    let unreachable = 0
    for (;;) {
      if (interrupt.requested) {
        await request(`${bridgeBaseUrl()}/bridge/api/harness/pending/cancel`, { method: 'POST', signal: AbortSignal.timeout(10_000) })
          .catch((error: unknown) => { err(`anton: could not cancel the queued ${action}: ${String(error)}`) })
        err(`anton: ${action} cancelled`)
        return 130
      }
      await sleep(pollMs)
      let status: WaitStatus
      try {
        status = parseWaitStatus(await (await request(`${bridgeBaseUrl()}/bridge/api/status`, { signal: AbortSignal.timeout(10_000) })).text())
        unreachable = 0
      } catch (error) {
        unreachable += 1
        if (unreachable >= 20) {
          err(`anton: bridge stopped answering while ${action} waited (${error instanceof Error ? error.message : String(error)})`)
          return 1
        }
        continue
      }
      if (status.pending_change !== null && status.pending_change !== undefined) {
        announce(status)
        continue
      }
      const last = status.last_change
      const mine = last?.action === action
      if (mine && last.outcome === 'done') {
        out(`anton: ${action} done`)
        return 0
      }
      if (mine && last.outcome === 'gave-up') {
        err(`anton: ${action} not done: ${last.detail ?? 'work was still running'}`)
        return 1
      }
      if (mine && last.outcome === 'failed') {
        err(`anton: ${action} failed after waiting: ${last.detail ?? 'unknown error'}`)
        return 1
      }
      err(`anton: ${action} was cancelled`)
      return 1
    }
  } finally {
    removeInterrupt()
  }
}
