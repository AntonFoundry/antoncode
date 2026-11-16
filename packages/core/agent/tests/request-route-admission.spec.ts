import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry, { AgentRouteDeniedError } from '@deepseek-ai/dsh-agent'
import type { Agent, AgentRequestRouteGuard } from '@deepseek-ai/dsh-agent'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { Session, SessionId } from '@deepseek-ai/dsh-session'

function subject(id: string): Agent {
  return { id: SessionId(id), session: Session.create(SessionId(id)) } as Agent
}

async function setup() {
  const ctx = new Context()
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AgentRegistry)
  const root = subject('root')
  const child = subject('child')
  const leaveRoot = ctx.agents.enter(root, undefined)
  const leaveChild = ctx.agents.enter(child, root)
  return { ctx, root, child, leaveRoot, leaveChild }
}

const allowed = { provider: 'example', model: 'allowed' }
const denied = { provider: 'example', model: 'denied' }

describe('Agent request-route admission', () => {
  it('passes exact runtime ownership and preserves candidate denial identity', async () => {
    const { ctx, root, child } = await setup()
    try {
      const denial = new AgentRouteDeniedError('not approved')
      const factory = vi.fn<AgentRequestRouteGuard>((agent, parent) => (route) => {
        expect(agent).toBe(child)
        expect(parent).toBe(root)
        if (route.model === 'denied') throw denial
      })
      ctx.agents.registerRequestRouteGuard(ctx, factory)
      const check = ctx.agents.captureRequestRouteAdmission(child)
      expect(() =>{  check(allowed) }).not.toThrow()
      expect(() =>{  check(denied) }).toThrow(denial)
      expect(denial.code).toBe('AGENT_ROUTE_DENIED')
      expect(factory).toHaveBeenCalledOnce()
    } finally { await ctx.fiber.dispose() }
  })

  it('provides undefined ownership for roots without inferring session lineage', async () => {
    const { ctx, root } = await setup()
    try {
      const factory = vi.fn<AgentRequestRouteGuard>(() => () => {})
      ctx.agents.registerRequestRouteGuard(ctx, factory)
      ctx.agents.captureRequestRouteAdmission(root)(allowed)
      expect(factory).toHaveBeenCalledWith(root, undefined)
    } finally { await ctx.fiber.dispose() }
  })

  it('rejects stale Agents, removed owners and same-id replacements', async () => {
    const { ctx, root, child, leaveRoot, leaveChild } = await setup()
    try {
      expect(() => ctx.agents.captureRequestRouteAdmission(subject('child'))).toThrow('exact live Agent')
      const check = ctx.agents.captureRequestRouteAdmission(child)
      leaveRoot()
      expect(() => { ctx.agents.captureRequestRouteAdmission(child) }).toThrow('no longer live')
      expect(() =>{  check(allowed) }).toThrow('no longer live')
      const leaveReplacement = ctx.agents.enter(subject('root'), undefined)
      expect(() =>{  check(allowed) }).toThrow('no longer live')
      leaveReplacement()
      const leaveSameOwner = ctx.agents.enter(root, undefined)
      expect(() => { check(allowed) }).toThrow('no longer live')
      leaveSameOwner()
      leaveChild()
      const leaveSameChild = ctx.agents.enter(subject('child'), undefined)
      expect(() =>{  check(allowed) }).toThrow('no longer live')
      leaveSameChild()
      expect(root.id).toBe(SessionId('root'))
    } finally { await ctx.fiber.dispose() }
  })

  it('retains removed guard fences and enrolls new guards before checks', async () => {
    const { ctx, child } = await setup()
    try {
      const remove = ctx.agents.registerRequestRouteGuard(ctx, () => () => {})
      const check = ctx.agents.captureRequestRouteAdmission(child)
      remove()
      expect(() =>{  check(allowed) }).toThrow('policy was removed')
      const fresh = ctx.agents.captureRequestRouteAdmission(child)
      ctx.agents.registerRequestRouteGuard(ctx, () => () => { throw new AgentRouteDeniedError('later denial') })
      expect(() =>{  fresh(allowed) }).toThrow('later denial')
    } finally { await ctx.fiber.dispose() }
  })

  it('keeps named requirements across provider replacement for the exact entry', async () => {
    const { ctx, child, leaveChild } = await setup()
    try {
      ctx.agents.requireRequestRouteGuard(child, 'policy')
      ctx.agents.requireRequestRouteGuard(child, 'policy')
      expect(() => { ctx.agents.captureRequestRouteAdmission(child) }).toThrow('policy "policy" is unavailable')
      const remove = ctx.agents.registerRequestRouteGuard(ctx, () => () => {}, 'policy')
      expect(() => { ctx.agents.registerRequestRouteGuard(ctx, () => () => {}, 'policy') }).toThrow('already registered')
      const old = ctx.agents.captureRequestRouteAdmission(child)
      remove()
      expect(() => { ctx.agents.captureRequestRouteAdmission(child) }).toThrow('policy "policy" is unavailable')
      ctx.agents.registerRequestRouteGuard(ctx, () => () => {}, 'policy')
      expect(() => { old(allowed) }).toThrow('policy was removed')
      expect(() => { ctx.agents.captureRequestRouteAdmission(child)(allowed) }).not.toThrow()
      leaveChild()
      const replacement = subject('child')
      ctx.agents.enter(replacement, undefined)
      expect(() => { ctx.agents.captureRequestRouteAdmission(replacement)(allowed) }).not.toThrow()
      expect(() => { ctx.agents.requireRequestRouteGuard(child, 'policy') }).toThrow('exact live Agent')
    } finally { await ctx.fiber.dispose() }
  })

  it('carries known requirements from unpublished setup across provider reload', async () => {
    const { ctx, root } = await setup()
    try {
      const neverObserved = subject('never-observed')
      const clearNever = ctx.agents.requireRequestRouteGuardIfKnown(ctx, neverObserved, 'policy')
      const leaveNever = ctx.agents.enter(neverObserved, root)
      expect(ctx.agents.hasRequiredRequestRouteGuard(neverObserved, 'policy')).toBe(false)
      clearNever()
      leaveNever()
      const remove = ctx.agents.registerRequestRouteGuard(ctx, () => () => {}, 'policy')
      remove()
      const later = subject('new-child')
      const clearMarker = ctx.agents.requireRequestRouteGuardIfKnown(ctx, later, 'policy')
      const leaveLater = ctx.agents.enter(later, root)
      clearMarker()
      expect(ctx.agents.hasRequiredRequestRouteGuard(later, 'policy')).toBe(true)
      expect(() => { ctx.agents.captureRequestRouteAdmission(later) }).toThrow('policy "policy" is unavailable')
      ctx.agents.registerRequestRouteGuard(ctx, () => () => {}, 'policy')
      expect(() => { ctx.agents.captureRequestRouteAdmission(later)(allowed) }).not.toThrow()
      leaveLater()
      expect(() => { ctx.agents.hasRequiredRequestRouteGuard(later, 'policy') }).toThrow('exact live Agent')
    } finally { await ctx.fiber.dispose() }
  })

  it('drops an unpublished requirement marker when its owner unloads', async () => {
    const { ctx, root } = await setup()
    try {
      ctx.agents.registerRequestRouteGuard(ctx, () => () => {}, 'policy')
      const child = subject('unpublished')
      const plugin = await ctx.plugin({ name: 'pending-policy', inject: ['agents'], apply(inner: Context) {
        inner.agents.requireRequestRouteGuardIfKnown(inner, child, 'policy')
      } })
      await plugin.dispose()
      const leave = ctx.agents.enter(child, root)
      expect(ctx.agents.hasRequiredRequestRouteGuard(child, 'policy')).toBe(false)
      leave()
    } finally { await ctx.fiber.dispose() }
  })

  it('rejects a new requirement introduced inside a check or verifier', async () => {
    for (const phase of ['check', 'verify'] as const) {
      const { ctx, child } = await setup()
      try {
        ctx.agents.registerRequestRouteGuard(ctx, () => () => {
          if (phase === 'check') ctx.agents.requireRequestRouteGuard(child, 'new-policy')
          return () => { if (phase === 'verify') ctx.agents.requireRequestRouteGuard(child, 'new-policy') }
        })
        expect(() => { ctx.agents.captureRequestRouteAdmission(child)(allowed) }).toThrow('policy changed during evaluation')
        expect(() => { ctx.agents.captureRequestRouteAdmission(child) }).toThrow('new-policy" is unavailable')
      } finally { await ctx.fiber.dispose() }
    }
  })

  it('fences guard-owner disposal and Agent service disposal', async () => {
    const { ctx, child } = await setup()
    const owner = await ctx.plugin({ name: 'route-policy-test', inject: ['agents'], apply(inner: Context) {
      inner.agents.registerRequestRouteGuard(inner, () => () => {})
    } })
    const check = ctx.agents.captureRequestRouteAdmission(child)
    await owner.dispose()
    expect(() =>{  check(allowed) }).toThrow()
    const afterRemoval = ctx.agents.captureRequestRouteAdmission(child)
    await ctx.fiber.dispose()
    expect(() =>{  afterRemoval(allowed) }).toThrow()
  })

  it('freezes detached scalar routes and detects registration changes in checks', async () => {
    const { ctx, child } = await setup()
    try {
      const input = { ...allowed, reasoningEffort: 'ignored' }
      let removeLate: (() => void) | undefined
      ctx.agents.registerRequestRouteGuard(ctx, () => (route) => {
        expect(Object.isFrozen(route)).toBe(true)
        expect(route).toEqual(allowed)
        input.model = 'changed'
        removeLate = ctx.agents.registerRequestRouteGuard(ctx, () => () => {})
        removeLate()
      })
      expect(() =>{  ctx.agents.captureRequestRouteAdmission(child)(input) }).toThrow('policy changed during evaluation')
      expect(input.model).toBe('changed')
    } finally { await ctx.fiber.dispose() }
  })

  it('runs pure final verifiers after all route checks', async () => {
    const { ctx, child } = await setup()
    try {
      let authorized = true
      ctx.agents.registerRequestRouteGuard(ctx, () => () => {
        if (!authorized) throw new Error('stale before check')
        return () => { if (!authorized) throw new Error('stale after check') }
      })
      ctx.agents.registerRequestRouteGuard(ctx, () => () => { authorized = false })
      expect(() =>{  ctx.agents.captureRequestRouteAdmission(child)(allowed) }).toThrow('stale after check')
    } finally { await ctx.fiber.dispose() }
  })
})
