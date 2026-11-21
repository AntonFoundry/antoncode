/**
 * Owner-only HTTP report of the work running across every Workspace: running
 * turns, subagents, and background jobs. The Anton Bridge reads it before it
 * restarts or stops the Harness, so a restart waits for work instead of
 * killing it.
 * @module @deepseek-ai/dsh-api-workspace-controller/activity-report
 */

import type { Context } from '@deepseek-ai/cordis'
import type { HostConnectionFetch } from '@deepseek-ai/dsh-client-connection'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ActiveSession, SessionActivity, Workspace } from '@deepseek-ai/dsh-workspace'

/** Absolute path of the report route below the shared `/api` channel. */
export const ACTIVITY_REPORT_PATH = '/api/workspaces/active'

/** Activity families that do not die with a restart; durable reminders re-arm on the next start. */
const DEFAULT_IGNORED_KINDS: readonly string[] = ['schedule']

/** One active session in the report. */
export interface ActivityReportSession {
  readonly sessionId: string
  readonly activity: readonly { readonly kind: string; readonly items?: readonly { readonly id: string; readonly label?: string }[] }[]
}

/** The busy report: what a Harness restart would kill. */
export interface ActivityReport {
  /** True while any counted work remains. */
  readonly busy: boolean
  /** Counted work by family: one per running `turn`, one per listed item otherwise. */
  readonly counts: Readonly<Record<string, number>>
  /** Workspaces with active sessions, in registry order. */
  readonly workspaces: readonly {
    readonly id: string
    readonly title: string
    readonly path: string
    readonly sessions: readonly ActivityReportSession[]
  }[]
  /** Active sessions no Workspace accounts for. */
  readonly unattributed: readonly ActivityReportSession[]
}

/** What the caller of the report does not count as work. */
export interface ActivityReportOptions {
  /**
   * The asking session and its ancestors. Their own running turn is the
   * question being asked, and an ancestor lists the asker as a running
   * subagent, so neither blocks the answer.
   */
  readonly excludedSessions?: ReadonlySet<string>
  /** Activity families left out; defaults to the families that survive a restart. */
  readonly ignoredKinds?: readonly string[]
}

/**
 * Reduce raw per-session activity to the report a restart guard reads.
 * @param active - sessions the Workspace registry found active.
 * @param workspaces - the registry's Workspaces, supplying labels and order.
 * @param options - which work the caller does not count.
 * @returns the grouped report; `busy` is false when nothing counted remains.
 */
export function buildActivityReport(
  active: readonly ActiveSession[],
  workspaces: readonly Workspace[],
  options: ActivityReportOptions = {},
): ActivityReport {
  const excluded = options.excludedSessions ?? new Set<string>()
  const ignored = new Set(options.ignoredKinds ?? DEFAULT_IGNORED_KINDS)
  const counts: Record<string, number> = {}
  const reported = new Map<string, ActivityReportSession>()
  for (const entry of active) {
    const activity = entry.activity.flatMap(item => countedActivity(entry.sessionId, item, excluded, ignored))
    if (activity.length === 0) continue
    for (const item of activity) counts[item.kind] = (counts[item.kind] ?? 0) + (item.items?.length ?? 1)
    reported.set(entry.sessionId, { sessionId: entry.sessionId, activity })
  }
  const attributed = new Set<string>()
  const grouped = workspaces.flatMap((workspace) => {
    const sessions = active
      .filter(entry => entry.workspaceId === workspace.id && reported.has(entry.sessionId))
      .map((entry) => {
        attributed.add(entry.sessionId)
        return reported.get(entry.sessionId) as ActivityReportSession
      })
    return sessions.length === 0 ? [] : [{ id: workspace.id, title: workspace.title, path: workspace.path, sessions }]
  })
  const unattributed = [...reported.values()].filter(session => !attributed.has(session.sessionId))
  return { busy: reported.size > 0, counts, workspaces: grouped, unattributed }
}

/** One family's counted remainder for a session, or nothing when the caller does not count it. */
function countedActivity(
  sessionId: SessionId,
  activity: SessionActivity,
  excluded: ReadonlySet<string>,
  ignored: ReadonlySet<string>,
): ActivityReportSession['activity'] {
  const kind: string = activity.kind
  if (ignored.has(kind)) return []
  if (kind === 'turn') return excluded.has(sessionId) ? [] : [{ kind }]
  if (activity.items === undefined) return [{ kind }]
  const items = kind === 'subagent' ? activity.items.filter(item => !excluded.has(item.id)) : activity.items
  return items.length === 0 ? [] : [{ kind, items }]
}

/**
 * The asking session plus every ancestor reachable through live Session
 * headers. A looping lineage is visited once.
 * @param caller - the session that asked, when the request names one.
 * @param parentOf - the parent session of a session id, from live headers.
 * @returns the excluded session ids; empty without a caller.
 */
export function callerLineage(caller: string | undefined, parentOf: (id: SessionId) => SessionId | undefined): Set<string> {
  const lineage = new Set<string>()
  let current = caller === undefined ? undefined : caller as SessionId
  while (current !== undefined && !lineage.has(current)) {
    lineage.add(current)
    current = parentOf(current)
  }
  return lineage
}

/**
 * Serve {@link ACTIVITY_REPORT_PATH} to the authenticated owner. Query
 * parameters: `caller` (the asking session id) and `ignore` (comma-separated
 * families to leave out; defaults to `schedule`).
 * @param ctx - fiber that owns the route registration.
 * @param fetchRoutes - Connection's exact, owner-only Fetch registry.
 */
export function mountActivityReport(ctx: Context, fetchRoutes: HostConnectionFetch): void {
  ctx.effect(() => fetchRoutes.register({
    path: ACTIVITY_REPORT_PATH,
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const query = new URL(request.url).searchParams
      const headers = new Map<string, SessionId | undefined>()
      for (const session of ctx.get('sessions')?.list() ?? []) headers.set(session.id, session.header.parentSession)
      const ignore = query.get('ignore')
      const report = buildActivityReport(
        await ctx.workspaceRegistry.activeSessions(),
        ctx.workspaceRegistry.list(),
        {
          excludedSessions: callerLineage(query.get('caller') ?? undefined, id => headers.get(id)),
          ...ignore === null ? {} : { ignoredKinds: ignore.split(',').filter(kind => kind !== '') },
        },
      )
      return Response.json(report, { headers: { 'cache-control': 'no-store' } })
    },
  }), `workspace-controller: GET ${ACTIVITY_REPORT_PATH}`)
}
