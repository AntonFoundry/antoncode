import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { HostConnectionService } from '@deepseek-ai/dsh-client-connection'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import Storage from '@deepseek-ai/dsh-storage'
import { DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import WorkspaceRegistry from '@deepseek-ai/dsh-workspace'
import RemoteAccessService from '@deepseek-ai/dsh-api-remote-access'
import WorkspaceController from '../src/index.ts'
import { buildActivityReport, callerLineage } from '../src/activity-report.ts'
import { MemoryStorageBackend } from '../../../storage/storage-domain/tests/helpers/memory-backend.ts'

declare module '@deepseek-ai/dsh-workspace/types' {
  interface SessionActivityKindMap {
    turn: true
    job: true
    subagent: true
    schedule: true
  }
}

const roots: Context[] = []
const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map(ctx => ctx.fiber.dispose()))
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** A Workspace registry with the controller mounted, and the HTTP carrier arriving afterwards. */
async function harness() {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'dsh-activity-report-')))
  tempDirs.push(root)
  const ctx = new Context()
  roots.push(ctx)
  await ctx.plugin(SessionStore)
  await ctx.plugin(Storage)
  ctx.storage.backend.register('memory', new MemoryStorageBackend())
  const storageDomain = new DomainFacility(ctx, { backend: 'memory', routes: {} })
  ctx.storage.mount('domain', storageDomain)
  ctx.provide('storageDomain', storageDomain)
  ctx.provide('sessionPersistence', { list: () => Promise.resolve([]) } as never)
  await ctx.plugin(WorkspaceRegistry)
  const dispose = (): void => {}
  ctx.provide('typert', {
    lookups: { configure: () => dispose },
    contexts: { configureHost: () => dispose },
    resources: { register: vi.fn(() => dispose) },
  } as never)
  new RemoteAccessService(ctx)
  new WorkspaceController(ctx, { documentsDirectory: root })
  const carrier = ctx.plugin((scope) => {
    new HostConnectionService(scope, [], {} as ConstructorParameters<typeof HostConnectionService>[2])
  })
  await carrier.await()
  const dir = join(root, 'project')
  mkdirSync(dir)
  const workspace = await ctx.workspaceRegistry.create(dir)
  const connection = ctx.get('connection')!
  const routes = connection.createSharedFetchHandler('/api')
  const report = async (query = ''): Promise<Record<string, unknown>> => {
    const response = await routes.fetch(new Request(`http://localhost/api/workspaces/active${query}`), connection.browserPeer)
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    return await response.json() as Record<string, unknown>
  }
  return { ctx, dir, workspace, connection, routes, report }
}

describe('GET /api/workspaces/active', () => {
  it('is empty while nothing runs and reports each family under its workspace', async () => {
    const { ctx, dir, workspace, report } = await harness()
    const turn = ctx.sessions.create(SessionId('turn-session'), { meta: { cwd: dir } })
    const jobs = ctx.sessions.create(SessionId('job-session'), { meta: { cwd: dir } })
    await workspace.attachSession(turn.id)
    await workspace.attachSession(jobs.id)
    expect(await report()).toMatchObject({ busy: false, counts: {}, workspaces: [], unattributed: [] })

    ctx.on('workspace/session-activity', async ({ sessionId }, next) => {
      const rest = await next()
      if (sessionId === 'turn-session') return [{ kind: 'turn' }, ...rest]
      if (sessionId === 'job-session') return [{ kind: 'job', items: [{ id: 'job-1', label: 'dev server' }] }, ...rest]
      return rest
    })

    expect(await report()).toEqual({
      busy: true,
      counts: { turn: 1, job: 1 },
      workspaces: [{
        id: workspace.id,
        title: 'project',
        path: dir,
        sessions: expect.arrayContaining([
          { sessionId: 'turn-session', activity: [{ kind: 'turn' }] },
          { sessionId: 'job-session', activity: [{ kind: 'job', items: [{ id: 'job-1', label: 'dev server' }] }] },
        ]),
      }],
      unattributed: [],
    })
  })

  it('does not count a durable reminder, and `ignore` replaces that default', async () => {
    const { ctx, dir, workspace, report } = await harness()
    const session = ctx.sessions.create(SessionId('reminder-session'), { meta: { cwd: dir } })
    await workspace.attachSession(session.id)
    ctx.on('workspace/session-activity', async ({ sessionId }, next) => {
      const rest = await next()
      return sessionId === 'reminder-session' ? [{ kind: 'schedule', items: [{ id: 'r1' }] }, ...rest] : rest
    })
    expect(await report()).toMatchObject({ busy: false })
    expect(await report('?ignore=job')).toMatchObject({ busy: true, counts: { schedule: 1 } })
  })

  it('leaves out the asking session turn and the ancestor that lists it as a running subagent', async () => {
    const { ctx, dir, workspace, report } = await harness()
    const parent = ctx.sessions.create(SessionId('parent'), { meta: { cwd: dir } })
    const child = ctx.sessions.create(SessionId('child'), { meta: { cwd: dir, parentSession: parent.id } })
    await workspace.attachSession(parent.id)
    await workspace.attachSession(child.id)
    ctx.on('workspace/session-activity', async ({ sessionId }, next) => {
      const rest = await next()
      if (sessionId === 'parent') return [{ kind: 'turn' }, { kind: 'subagent', items: [{ id: 'child' }] }, ...rest]
      if (sessionId === 'child') return [{ kind: 'turn' }, ...rest]
      return rest
    })
    expect(await report()).toMatchObject({ busy: true, counts: { turn: 2, subagent: 1 } })
    // The child is the caller: its own turn and its parent's turn and subagent row are the question itself.
    expect(await report('?caller=child')).toMatchObject({ busy: false, counts: {} })
  })

  it('still counts the caller own background job and every other session', async () => {
    const { ctx, dir, workspace, report } = await harness()
    const caller = ctx.sessions.create(SessionId('caller'), { meta: { cwd: dir } })
    const other = ctx.sessions.create(SessionId('other'), { meta: { cwd: dir } })
    await workspace.attachSession(caller.id)
    await workspace.attachSession(other.id)
    ctx.on('workspace/session-activity', async ({ sessionId }, next) => {
      const rest = await next()
      if (sessionId === 'caller') return [{ kind: 'turn' }, { kind: 'job', items: [{ id: 'j1' }] }, ...rest]
      if (sessionId === 'other') return [{ kind: 'turn' }, ...rest]
      return rest
    })
    expect(await report('?caller=caller')).toMatchObject({ busy: true, counts: { job: 1, turn: 1 } })
  })

  it('answers GET only', async () => {
    const { connection, routes } = await harness()
    expect((await routes.fetch(new Request('http://localhost/api/workspaces/active', { method: 'POST', body: '{}' }), connection.browserPeer)).status).not.toBe(200)
  })

  it('stops answering once the controller is disposed', async () => {
    const { ctx, routes, connection } = await harness()
    await ctx.fiber.dispose()
    roots.length = 0
    const response = await routes.fetch(new Request('http://localhost/api/workspaces/active'), connection.browserPeer)
    expect(response.status).toBe(404)
  })
})

describe('buildActivityReport', () => {
  it('groups unattributed sessions separately and keeps registry order', () => {
    const report = buildActivityReport(
      [{ sessionId: SessionId('loose'), activity: [{ kind: 'turn' }] }],
      [],
    )
    expect(report).toEqual({ busy: true, counts: { turn: 1 }, workspaces: [], unattributed: [{ sessionId: 'loose', activity: [{ kind: 'turn' }] }] })
  })

  it('drops a family whose every item is excluded', () => {
    const report = buildActivityReport(
      [{ sessionId: SessionId('p'), activity: [{ kind: 'subagent', items: [{ id: 'me' }] }] }],
      [],
      { excludedSessions: new Set(['me']) },
    )
    expect(report.busy).toBe(false)
  })
})

describe('callerLineage', () => {
  it('walks parents once, survives a looping lineage, and is empty without a caller', () => {
    const parents = new Map<string, string>([['c', 'b'], ['b', 'a'], ['a', 'c']])
    const parentOf = (id: string): ReturnType<typeof SessionId> | undefined => {
      const parent = parents.get(id)
      return parent === undefined ? undefined : SessionId(parent)
    }
    expect([...callerLineage('c', parentOf)].sort()).toEqual(['a', 'b', 'c'])
    expect(callerLineage(undefined, parentOf).size).toBe(0)
  })
})
