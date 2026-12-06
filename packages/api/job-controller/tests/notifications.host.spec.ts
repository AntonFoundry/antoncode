import { HostConnectionService } from '@deepseek-ai/dsh-client-connection'
import TypertRegistry from '@deepseek-ai/dsh-typert-registry'
import { expect, it, vi } from 'vitest'
import { JobController } from '../src/index.ts'
import { harness, registerAgent, startJob } from './host-harness.ts'

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface PrincipalMap {
    'notice-test-guest': { readonly kind: 'notice-test-guest' }
  }
}

it('offers only the owner a bounded inbox of explicit notices and descriptive background settlements', async () => {
  const ctx = await harness()
  await ctx.plugin(TypertRegistry)
  const controller = ctx.plugin(JobController, {})
  await controller.await()
  expect(ctx.get('userNotifications')).toBeUndefined()
  const carrier = ctx.plugin((scope) => {
    new HostConnectionService(scope, [], {} as ConstructorParameters<typeof HostConnectionService>[2])
  })
  await carrier.await()
  try {
    const connection = ctx.get('connection')!
    const inbox = ctx.get('userNotifications')!
    const routes = connection.createSharedFetchHandler('/api')
    const guest = connection.createPeer({ principal: { kind: 'notice-test-guest' } })
    const url = 'http://localhost/api/user-notifications'
    const get = () => routes.fetch(new Request(url), connection.browserPeer)
    const post = (body: string) => new Request(url, { method: 'POST', body })
    const owner = await registerAgent(ctx, 'notice-owner')
    const delivered = vi.fn()
    const disposeDeliveries = inbox.subscribeSettlements(delivered)
    const background = startJob(ctx, { label: 'Run checks', owner: owner.id })
    background.append('secret output')
    await background.settle({ status: 'failed', detail: 'Exit code 1', result: 'secret result' })
    const waited = startJob(ctx)
    const wait = ctx.jobs.wait(waited.id, 1_000)
    await waited.settle({ status: 'completed' })
    await wait
    inbox.publishNative({ id: 'n1', title: 'Done', body: 'Explicit summary' })
    inbox.publishNative({ id: 'n1', title: 'Duplicate', body: 'Not replacing it' })
    expect((await routes.fetch(new Request(url), guest)).status).toBe(403)
    expect((await routes.fetch(post('{"ids":["native:n1"]}'), guest)).status).toBe(403)
    const response = await get()
    expect(response.headers.get('cache-control')).toBe('no-store')
    const { notifications } = await response.json() as { notifications: Record<string, unknown>[] }
    expect(JSON.stringify(notifications)).not.toContain('secret')
    expect(delivered).toHaveBeenCalledExactlyOnceWith({ kind: 'bash', status: 'failed' })
    disposeDeliveries()
    await owner.disposeScope()
    expect(notifications.map(({ createdAt, ...notice }) => {
      expect(typeof createdAt).toBe('number')
      return notice
    })).toEqual([
      { id: 'native:n1', delivery: 'native', title: 'Done', body: 'Explicit summary', read: false },
      { id: `job:${background.id}`, kind: 'job-failed', delivery: 'browser', title: 'Run checks', body: 'Exit code 1', sessionId: owner.id, read: false },
    ])
    expect((await routes.fetch(post('{"ids":[42]}'), connection.browserPeer)).status).toBe(400)
    expect((await routes.fetch(post('{'), connection.browserPeer)).status).toBe(400)
    expect(await (await routes.fetch(post('{"ids":["native:n1","absent"]}'), connection.browserPeer)).json()).toEqual({ ok: true })
    const marked = await (await get()).json() as { notifications: { read: boolean }[] }
    expect(marked.notifications[0]?.read).toBe(true)
    expect((await routes.fetch(post('{"ids":["native:n1"],"action":"unknown"}'), connection.browserPeer)).status).toBe(400)
    expect((await routes.fetch(post('{"ids":["native:n1"],"action":"dismiss"}'), guest)).status).toBe(403)
    expect(await (await routes.fetch(post('{"ids":["native:n1"],"action":"dismiss"}'), connection.browserPeer)).json()).toEqual({ ok: true })
    const remaining = await (await get()).json() as { notifications: { id: string }[] }
    expect(remaining.notifications.map(notice => notice.id)).toEqual([`job:${background.id}`])
    for (let i = 0; i < 100; i++) inbox.publishNative({ id: `next-${i}`, title: 'Title', body: 'Body' })
    const overflow = await (await get()).json() as { notifications: { id: string }[] }
    expect(overflow.notifications).toHaveLength(100)
    expect(overflow.notifications.at(-1)?.id).toBe('native:next-0')
    await controller.dispose()
    expect(ctx.get('userNotifications')).toBeUndefined()
    expect((await get()).status).toBe(404)
  } finally {
    await controller.dispose()
    await carrier.dispose()
  }
})
