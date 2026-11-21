import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import SessionStore, { SESSION_FORMAT_VERSION, SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionHeader } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import type { SessionPersistence } from '@deepseek-ai/dsh-session-persistence'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import { mountWorkingDirectoryFixture } from './working-directory-fixture.ts'
import { loadStoredSession, seedStoredSession } from './persistence-helpers.ts'
import { TestSessionQuery } from './test-session-query.ts'
import { dismissCatalogChild } from '../src/dismiss-child.ts'

const roots: string[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

const header: SessionHeader = {
  version: SESSION_FORMAT_VERSION,
  id: SessionId('dismiss-parent'),
  createdAt: 0,
  isSeeded: false,
}

/** Catalog event naming one continuable child. */
function catalogFact(seq: number, childId: string, label: string): SessionEvent<'subagent/catalog'> {
  return {
    type: 'subagent/catalog', seq: SessionSeq(seq), time: 0,
    data: { version: 0, childId: SessionId(childId), childCreatedAt: 1, mode: 'continuable', label },
  }
}

/** Boot the runtime with store, persistence, projections, and the test query. */
async function setup(): Promise<{ ctx: Context; runtime: SubagentRuntime; persistence: SessionPersistence }> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  const root = mkdtempSync(join(tmpdir(), 'dsh-subagent-dismiss-'))
  roots.push(root)
  await ctx.plugin(JsonlSessionPersistence, { root })
  await ctx.plugin(SessionProjectionRegistry)
  await mountWorkingDirectoryFixture(ctx)
  await ctx.plugin(TestSessionQuery)
  await ctx.plugin(SubagentRuntime)
  return { ctx, runtime: ctx.subagents, persistence: ctx.get('sessionPersistence')! }
}

/** Boot the runtime without persistence, for failure-mapping tests. */
async function setupWithoutPersistence(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await mountWorkingDirectoryFixture(ctx)
  await ctx.plugin(TestSessionQuery)
  await ctx.plugin(SubagentRuntime)
  return ctx
}

describe('SubagentRuntime.dismissCatalogChild', () => {
  it('appends the dismissal to a live parent and hides the child from listings', async () => {
    const { ctx, runtime } = await setup()
    const parent = ctx.sessions.create(SessionId('live-parent'))
    parent.append('subagent/catalog', catalogFact(0, 'live-child', 'Live').data)
    const receipt = await runtime.dismissCatalogChild({ parentSessionId: parent.id, childSessionId: SessionId('live-child') })
    expect(receipt).toEqual({ dismissed: true })
    const events = parent.snapshotEvents()
    expect(events.at(-1)).toMatchObject({ type: 'subagent/catalog/dismiss', data: { childId: SessionId('live-child') } })
    expect(await ctx.subagents.listChildren(parent.id)).toEqual([])
    parent.append('subagent/catalog', catalogFact(2, 'kept-child', 'Kept').data)
    expect(await ctx.subagents.listChildren(parent.id)).toMatchObject([{ id: SessionId('kept-child'), mode: 'continuable' }])
  })

  it('resolves an already-dismissed child without writing again', async () => {
    const { ctx, runtime } = await setup()
    const parent = ctx.sessions.create(SessionId('repeat-parent'))
    parent.append('subagent/catalog', catalogFact(0, 'repeat-child', 'Once').data)
    await runtime.dismissCatalogChild({ parentSessionId: parent.id, childSessionId: SessionId('repeat-child') })
    const events = parent.snapshotEvents()
    const receipt = await runtime.dismissCatalogChild({ parentSessionId: parent.id, childSessionId: SessionId('repeat-child') })
    expect(receipt).toEqual({ dismissed: true })
    expect(parent.snapshotEvents()).toHaveLength(events.length)
  })

  it('rejects an unknown child with subagent/unauthorized and keeps the chain usable', async () => {
    const { ctx, runtime } = await setup()
    const parent = ctx.sessions.create(SessionId('unknown-parent'))
    parent.append('subagent/catalog', catalogFact(0, 'known-child', 'Known').data)
    const failure = await runtime.dismissCatalogChild({
      parentSessionId: parent.id, childSessionId: SessionId('stranger'),
    }).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(RemoteError)
    expect((failure as RemoteError).code).toBe('subagent/unauthorized')
    // A rejected dismissal leaves the per-parent tail disposable for the next call.
    await expect(runtime.dismissCatalogChild({
      parentSessionId: parent.id, childSessionId: SessionId('known-child'),
    })).resolves.toEqual({ dismissed: true })
  })

  it('rejects an empty id at the wire boundary', async () => {
    const { runtime } = await setup()
    expect(() => runtime.dismissCatalogChild({
      parentSessionId: SessionId('parent'), childSessionId: SessionId(''),
    })).toThrow(RemoteError)
  })

  it('dismisses through a cold write handle when no live Agent carries the parent', async () => {
    const { ctx, persistence, runtime } = await setup()
    const cold = SessionId('cold-parent')
    const child = SessionId('cold-child')
    await seedStoredSession(persistence, { ...header, id: cold }, [catalogFact(0, 'cold-child', 'Cold')])
    const receipt = await runtime.dismissCatalogChild({ parentSessionId: cold, childSessionId: child })
    expect(receipt).toEqual({ dismissed: true })
    const stored = await loadStoredSession(persistence, cold)
    expect(stored.events.at(-1)).toMatchObject({
      type: 'subagent/catalog/dismiss', seq: 1, data: { childId: child },
    })
    expect(await ctx.subagents.listChildren(cold)).toEqual([])
  })

  it('stops descendant traversal at a dismissed child', async () => {
    const { ctx, persistence, runtime } = await setup()
    const root = SessionId('tree-parent')
    const branch = SessionId('dismissed-branch')
    const leaf = SessionId('hidden-leaf')
    const parentHeader = { ...header, id: root }
    const branchHeader: SessionHeader = { ...header, id: branch, isSeeded: false }
    await seedStoredSession(persistence, parentHeader, [catalogFact(0, 'dismissed-branch', 'Branch')])
    await seedStoredSession(persistence, branchHeader, [catalogFact(0, 'hidden-leaf', 'Leaf')])
    await runtime.dismissCatalogChild({ parentSessionId: root, childSessionId: branch })
    const rows = await ctx.subagents.listDescendants(root)
    expect(rows.map(row => row.id)).toEqual([])
    expect(rows.some(row => row.id === leaf)).toBe(false)
  })

  it('maps catalog read failures to gateway/internal', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(SessionProjectionRegistry)
    await mountWorkingDirectoryFixture(ctx)
    await ctx.plugin(SubagentRuntime)
    const failure = await ctx.subagents.dismissCatalogChild({
      parentSessionId: SessionId('no-query'), childSessionId: SessionId('child'),
    }).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(RemoteError)
    expect((failure as RemoteError).code).toBe('gateway/internal')
  })
})

describe('dismissCatalogChild operation', () => {
  it('wraps a failed cold append in gateway/internal', async () => {
    const { ctx, persistence } = await setup()
    const cold = SessionId('append-fail-parent')
    await seedStoredSession(persistence, { ...header, id: cold }, [catalogFact(0, 'child', 'Child')])
    vi.spyOn(persistence, 'open').mockRejectedValue(new Error('backend refused'))
    const failure = await dismissCatalogChild(ctx, {
      parentSessionId: cold, childSessionId: SessionId('child'),
    }).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(RemoteError)
    expect((failure as RemoteError).code).toBe('gateway/internal')
  })

  it('reports a live flush without durability listeners as an internal failure', async () => {
    const ctx = await setupWithoutPersistence()
    const parent = ctx.sessions.create(SessionId('no-flush-parent'))
    parent.append('subagent/catalog', catalogFact(0, 'child', 'Child').data)
    vi.spyOn(ctx.sessions, 'flush').mockResolvedValue(false)
    const failure = await dismissCatalogChild(ctx, {
      parentSessionId: parent.id, childSessionId: SessionId('child'),
    }).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(RemoteError)
    expect((failure as RemoteError).code).toBe('gateway/internal')
  })

  it('requires session persistence for a non-live parent', async () => {
    const ctx = await setupWithoutPersistence()
    const failure = await dismissCatalogChild(ctx, {
      parentSessionId: SessionId('ghost-parent'), childSessionId: SessionId('child'),
    }).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(RemoteError)
    expect((failure as RemoteError).code).toBe('gateway/internal')
  })
})
