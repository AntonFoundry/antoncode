import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import SessionStore, { Session, SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import Storage from '@deepseek-ai/dsh-storage'
import * as StorageJson from '@deepseek-ai/dsh-storage-json'
import * as StorageDomain from '@deepseek-ai/dsh-storage-domain'
import { describe, expect, it, vi } from 'vitest'
import SessionProjectionCache from '@deepseek-ai/dsh-session-projection-cache'
import { approvedRouteRevisionProjection } from '../src/approved-route-revision.ts'
import type {} from '../src/model-selection-state.ts'

const id = SessionId('approved-route-persisted-cache')
const route = { provider: 'alpha', model: 'first' }
const key = 'subagentApprovedRouteRevision'

async function mount(root: string) {
  const ctx = new Context()
  await ctx.plugin(Storage)
  await ctx.plugin(StorageJson, { root: join(root, 'cache') })
  await ctx.plugin(StorageDomain, { backend: 'json' })
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  const apply = vi.fn(approvedRouteRevisionProjection.apply)
  const revision = await ctx.sessionProjections.register({ ...approvedRouteRevisionProjection, apply })
  await ctx.plugin(SessionProjectionCache, { writeEveryEvents: 100, writeIntervalMs: 60_000 })
  await ctx.plugin(JsonlSessionPersistence, { root: join(root, 'logs'), compression: 'none' })
  return { ctx, apply, revision }
}

const recordPath = (root: string) => join(root, 'cache', 'session_projcache', 'sessions', `${id}.json`)

async function readLog(ctx: Context) {
  const handle = await ctx.sessionPersistence.open(id, 'read')
  try {
    return { ...(await handle.read()), meta: handle.header, inheritedEventCount: handle.inheritedEventCount }
  } finally { await handle.close() }
}

describe('approved route revision persisted cache', () => {
  it.each(['missing', 'incompatible', 'malformed'] as const)('reopens %s checkpoint and distinguishes hydration from cold reads', async (kind) => {
    const root = await mkdtemp(join(tmpdir(), 'approved-route-cache-'))
    let first: Awaited<ReturnType<typeof mount>> | undefined
    let reopened: Awaited<ReturnType<typeof mount>> | undefined
    try {
      first = await mount(root)
      const session = first.ctx.sessions.create(id)
      session.append('subagent/model-selection-policy', { allowedModels: [route] })
      session.append('model/selection', route)
      const writer = await first.ctx.sessionPersistence.create(session.header)
      try {
        await writer.append(session.snapshotEvents())
        await writer.flush()
      } finally { await writer.close() }
      await first.ctx.sessionProjectionCache.write(session)
      await first.ctx.fiber.dispose()
      first = undefined

      const path = recordPath(root)
      const doc = JSON.parse(await readFile(path, 'utf8')) as { record: { rows: Record<string, { ver: number; seq: number; val: unknown }> } }
      expect(doc.record.rows[key]).toMatchObject({ ver: 1, val: 0 })
      if (kind === 'missing') delete doc.record.rows.subagentApprovedRouteRevision
      else if (kind === 'incompatible') doc.record.rows[key]!.ver = 99
      else doc.record.rows[key]!.val = 'not-a-revision'
      await writeFile(path, JSON.stringify(doc))

      reopened = await mount(root)
      const log = await readLog(reopened.ctx)
      const expected = log.events.find(event => event.type === 'subagent/model-selection-policy')!.seq
      expect(log.events.length).toBeGreaterThan(1)
      reopened.apply.mockClear()
      if (kind === 'malformed') {
        expect(() => reopened!.ctx.sessionProjectionCache.coldSnapshot(log.meta, log.inheritedEventCount, log.events)).toThrow()
        expect(reopened.apply).not.toHaveBeenCalled()
      }
      if (kind !== 'malformed') {
        reopened.ctx.sessionProjectionCache.coldSnapshot(log.meta, log.inheritedEventCount, log.events)
        expect(reopened.apply.mock.calls.map(([, event]) => event.seq)).toEqual(log.events.map(event => event.seq))
        reopened.apply.mockClear()
      }
      const prepared = Session.create(id, log.events, log.meta, log.inheritedEventCount)
      reopened.ctx.sessionProjectionCache.hydratePrepared(prepared, log.events)
      expect(reopened.apply.mock.calls.slice(0, log.events.length).map(([, event]) => event.seq))
        .toEqual(log.events.map(event => event.seq))
      expect(reopened.revision.stateOf(prepared)).toBe(expected)
      const nextSeq = prepared.seq
      prepared.append('subagent/model-selection-policy', { allowedModels: [route] })
      expect(reopened.revision.stateOf(prepared)).toBe(nextSeq)
      const resumedWriter = await reopened.ctx.sessionPersistence.open(id, 'write')
      try {
        await resumedWriter.append(prepared.snapshotEvents().slice(log.events.length))
        await resumedWriter.flush()
      } finally { await resumedWriter.close() }
      await reopened.ctx.sessionProjectionCache.write(prepared)
      const repaired = JSON.parse(await readFile(path, 'utf8')) as { record: { rows: Record<string, { ver: number; seq: number; val: unknown }> } }
      expect(repaired.record.rows[key]).toMatchObject({ ver: 1, val: nextSeq })
      await reopened.ctx.fiber.dispose()
      reopened = await mount(root)
      const finalLog = await readLog(reopened.ctx)
      const finalSession = Session.create(id, finalLog.events, finalLog.meta, finalLog.inheritedEventCount)
      reopened.apply.mockClear()
      reopened.ctx.sessionProjectionCache.hydratePrepared(finalSession, finalLog.events)
      expect(reopened.apply).not.toHaveBeenCalled()
      expect(reopened.revision.stateOf(finalSession)).toBe(nextSeq)
    } finally {
      await reopened?.ctx.fiber.dispose()
      await first?.ctx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    }
  })
})
