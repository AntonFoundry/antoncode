import { Context } from '@deepseek-ai/cordis'
import SessionStore, { Session, SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { describe, expect, it } from 'vitest'
import { approvedRouteRevisionProjection } from '../src/approved-route-revision.ts'
import type {} from '../src/model-selection-state.ts'

const route = { provider: 'alpha', model: 'first' }

describe('approved route revision recovery', () => {
  it('restores valid, missing, incompatible, and overreaching checkpoints', async () => {
    const ctx = new Context()
    try {
      await ctx.plugin(SessionStore)
      await ctx.plugin(SessionProjectionRegistry)
      const revision = await ctx.sessionProjections.register(approvedRouteRevisionProjection)
      const session = ctx.sessions.create(SessionId('approved-revision'))
      session.append('subagent/model-selection-policy', { allowedModels: [route] })
      session.append('model/selection', route)
      const rows = ctx.sessionProjections.checkpoint(session)
      expect(rows['subagentApprovedRouteRevision']).toEqual({ ver: 1, seq: 1, val: 0 })
      session.append('subagent/model-selection-policy', { allowedModels: [route] })
      session.append('model/selection', route)
      const events = session.snapshotEvents()
      const expected = ctx.sessionProjections.checkpoint(session)['subagentApprovedRouteRevision']
      expect(revision.stateOf(session)).toBe(2)
      const floor = ctx.sessionProjections.restoreFloor(rows)!
      const suffix = events.slice(floor)
      expect(ctx.sessionProjections.restore(rows, suffix, floor, session.header, session.inheritedEventCount)
        .checkpoint['subagentApprovedRouteRevision']).toEqual(expected)
      for (const saved of [{}, { subagentApprovedRouteRevision: { ...rows['subagentApprovedRouteRevision']!, ver: 99 } }]) {
        const start = ctx.sessionProjections.restoreFloor(saved)!
        expect(start).toBe(0)
        expect(ctx.sessionProjections.restore(saved, events, start, session.header, session.inheritedEventCount)
          .checkpoint['subagentApprovedRouteRevision']).toEqual(expected)
      }
      const malformed = { subagentApprovedRouteRevision: { ...rows['subagentApprovedRouteRevision']!, val: 'not-a-revision' } }
      expect(() => ctx.sessionProjections.restore(malformed, events, SessionLogOffset(0), session.header, session.inheritedEventCount))
        .toThrow()
      expect(() => ctx.sessionProjections.restore(rows, [], SessionLogOffset(1), session.header, session.inheritedEventCount))
        .toThrow('re-read from seq 0')
      expect(ctx.sessionProjections.restore(rows, events.slice(0, 1), SessionLogOffset(0), session.header, session.inheritedEventCount)
        .checkpoint['subagentApprovedRouteRevision']).toEqual({ ver: 1, seq: 0, val: 0 })
    } finally { await ctx.fiber.dispose() }
  })

  it('replays inherited policy and updates after the seed cut', async () => {
    const ctx = new Context()
    try {
      await ctx.plugin(SessionStore)
      await ctx.plugin(SessionProjectionRegistry)
      const revision = await ctx.sessionProjections.register(approvedRouteRevisionProjection)
      const source = ctx.sessions.create(SessionId('revision-source'))
      source.append('subagent/model-selection-policy', { allowedModels: [route] })
      source.append('model/selection', route)
      const inherited = source.snapshotEvents()
      const seed = ctx.sessions.create(SessionId('revision-seed'), {
        seed: inherited, inheritedEventCount: SessionLogOffset(inherited.length), meta: { isSeeded: true },
      })
      expect(revision.stateOf(seed)).toBe(0)
      const restored = ctx.sessionProjections.restore({}, inherited, SessionLogOffset(0), seed.header, seed.inheritedEventCount)
      expect(restored.checkpoint['subagentApprovedRouteRevision']?.val).toBe(0)
      const prepared = Session.create(SessionId('revision-prepared'), inherited,
        { ...seed.header, id: SessionId('revision-prepared') }, seed.inheritedEventCount)
      ctx.sessionProjections.hydrate(prepared, {}, inherited, SessionLogOffset(0))
      expect(revision.stateOf(prepared)).toBe(0)
      const seq = seed.seq
      seed.append('subagent/model-selection-policy', { allowedModels: [route] })
      expect(revision.stateOf(seed)).toBe(seq)
    } finally { await ctx.fiber.dispose() }
  })
})
