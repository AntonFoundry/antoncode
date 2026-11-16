import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { Session, SessionId } from '@deepseek-ai/dsh-session'

function subject(id: string): Agent {
  return { id: SessionId(id), session: Session.create(SessionId(id)) } as Agent
}

describe('Agent live identity capture', () => {
  it.each(['agent', 'owner'] as const)('rejects a %s detaching during a held creation announcement', async (which) => {
    const ctx = new Context()
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    try {
      const root = subject('held-root')
      const child = subject('held-child')
      const leaveRoot = ctx.agents.enter(root, undefined)
      const leaveChild = ctx.agents.enter(child, root)
      const target = which === 'owner' ? root : child
      const leave = which === 'owner' ? leaveRoot : leaveChild
      const check = ctx.agents.captureLiveIdentity(child)
      ctx.on('agent/created', async ({ agent }) => {
        if (agent !== target) return
        entered.resolve(undefined)
        await release.promise
      })
      const announced = ctx.agents.announce(target, 'startup')
      await entered.promise
      leave()
      expect(ctx.agents.get(target.id)).toBe(target)
      expect(() => { check() }).toThrow('no longer live')
      expect(() => { ctx.agents.captureLiveIdentity(child) }).toThrow('no longer live')
      release.resolve(undefined)
      await announced
      leaveRoot()
      leaveChild()
    } finally { release.resolve(undefined); await ctx.fiber.dispose() }
  })

  it('fences exact Agent and owner entries even when the same objects re-enter', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AgentRegistry)
    try {
      const root = subject('identity-root')
      const child = subject('identity-child')
      const leaveRoot = ctx.agents.enter(root, undefined)
      const leaveChild = ctx.agents.enter(child, root)
      const check = ctx.agents.captureLiveIdentity(child)
      expect(() => { check() }).not.toThrow()
      leaveRoot()
      expect(() => { check() }).toThrow('no longer live')
      const leaveRootAgain = ctx.agents.enter(root, undefined)
      expect(() => { check() }).toThrow('no longer live')
      leaveRootAgain()
      leaveChild()
      const leaveChildAgain = ctx.agents.enter(child, undefined)
      expect(() => { check() }).toThrow('no longer live')
      leaveChildAgain()
    } finally { await ctx.fiber.dispose() }
  })
})
