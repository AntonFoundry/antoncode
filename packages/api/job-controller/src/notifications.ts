/** Bounded owner-facing notices, separate from job output and agent mail. */
import type { Context } from '@deepseek-ai/cordis'
import type { JobEvent } from '@deepseek-ai/dsh-jobs'
import type { HostConnectionFetch } from '@deepseek-ai/dsh-client-connection'

const CAPACITY = 100

type SettlementKind = 'job-completed' | 'job-failed' | 'job-killed'

interface Notice {
  id: string
  title: string
  body: string
  delivery: 'native' | 'browser'
  createdAt: number
  read: boolean
  kind?: SettlementKind
}

/** An explicit user notice already accepted by the native bridge. */
export interface NativeUserNotice {
  id: string
  title: string
  body: string
}

/** Optional host service used by Anton's native notification tool. */
export interface UserNotifications {
  /** Add the accepted bridge notice without requesting another OS banner. */
  publishNative(notice: NativeUserNotice): void
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Owner-only notification inbox contribution. */
    userNotifications: UserNotifications
  }
}

/** Register a process-local inbox only when the owner-only HTTP carrier is available.
 * @param ctx - job controller fiber; owns subscription and route disposal.
 * @param fetchRoutes - Connection's exact, owner-only Fetch registry.
 */
export function mountUserNotifications(ctx: Context, fetchRoutes: HostConnectionFetch): void {
  const notices = new Map<string, Notice>()
  function add(notice: Notice): void {
    if (notices.has(notice.id)) return
    notices.set(notice.id, notice)
    if (notices.size > CAPACITY) {
      for (const id of notices.keys()) {
        notices.delete(id)
        break
      }
    }
  }
  function recordSettlement(event: JobEvent): void {
    if (event.type !== 'settled' || event.awaited || event.cause === 'teardown') return
    const { job } = event
    if (job.status !== 'completed' && job.status !== 'failed' && job.status !== 'killed') return
    add({ id: `job:${job.id}`, kind: `job-${job.status}`, title: '', body: '',
      delivery: 'browser', createdAt: job.finishedAt ?? Date.now(), read: false })
  }
  ctx.effect(() => ctx.provide('userNotifications', {
    publishNative({ id, title, body }) {
      if (id.length === 0 || id.length > 200 || !body.trim()) return
      add({ id: `native:${id}`, title: title.slice(0, 200) || 'Anton', body: body.slice(0, 2000),
        delivery: 'native', createdAt: Date.now(), read: false })
    },
  }), 'job-controller: native notice input')
  ctx.effect(() => ctx.jobs.events.subscribe({ owners: 'all' }, recordSettlement), 'job-controller: notice settlements')
  const json = (data: unknown, status = 200): Response => Response.json(data, { status, headers: { 'Cache-Control': 'no-store' } })
  ctx.effect(() => fetchRoutes.register({
    path: '/api/user-notifications', methods: ['GET', 'POST'], requestBody: 'buffered',
    async fetch(request) {
      if (request.method === 'GET') return json({ notifications: [...notices.values()].reverse() })
      let data: unknown
      try { data = await request.json() } catch (error) {
        if (request.signal.aborted) throw error
        return json({ error: 'invalid-json' }, 400)
      }
      const ids = typeof data === 'object' && data !== null && 'ids' in data ? data.ids : undefined
      if (!Array.isArray(ids) || ids.length > CAPACITY
        || !ids.every((id: unknown): id is string => typeof id === 'string' && id.length > 0 && id.length <= 210)) {
        return json({ error: 'invalid-notice-ids' }, 400)
      }
      for (const id of ids) {
        const notice = notices.get(id)
        if (notice !== undefined) notice.read = true
      }
      return json({ ok: true })
    },
  }), 'job-controller: owner notification inbox')
}
