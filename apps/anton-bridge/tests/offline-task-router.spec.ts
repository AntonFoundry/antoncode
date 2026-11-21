import { expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { createOfflineConnectionRegistry } from '../src/offline-connection-registry.ts'
import { createOfflineTaskRouter } from '../src/offline-task-router.ts'

class FakeSocket extends EventEmitter {
  destroyed = false
  destroy() { this.destroyed = true; queueMicrotask(() => this.emit('close')) }
}

function setup() {
  const run = Object.freeze({})
  const registry = createOfflineConnectionRegistry(run, 1_000)
  const router = createOfflineTaskRouter()
  const socket = new FakeSocket()
  const handoff = { valid: true }
  const tracked = registry.track(run, 'grant', socket, () => router.stopPeerWork('peer'))
  const allows = () => handoff.valid && tracked(run, 'grant', socket)
  const runs: string[] = []
  const pending = new Map<string, PromiseWithResolvers<unknown>>()
  router.attach('peer', allows, {
    run(taskId, _task, signal) {
      runs.push(taskId)
      const job = Promise.withResolvers<unknown>()
      pending.set(taskId, job)
      signal.addEventListener('abort', () => { job.reject(new Error('aborted')) })
      return job.promise
    },
  })
  return { run, registry, router, handoff, runs, pending }
}

test('routes to an allowed peer, tracks completion, and refuses a duplicate task id', async () => {
  const { router, runs, pending } = setup()
  const outcome = router.dispatch('t1', 'peer', 'work')
  pending.get('t1')!.resolve('done')
  expect(await outcome).toEqual({ status: 'completed', result: 'done' })
  expect(router.dispatch('t1', 'peer', 'work')).rejects.toThrow('duplicate task id')
  expect(runs).toEqual(['t1'])
})

test('denies unknown peers and peers without a current handoff without sending', async () => {
  const { router, handoff, runs } = setup()
  expect(await router.dispatch('t1', 'stranger', 'work')).toEqual({ status: 'denied' })
  handoff.valid = false
  expect(await router.dispatch('t2', 'peer', 'work')).toEqual({ status: 'denied' })
  expect(runs).toEqual([])
})

test('revocation cancels in-flight work, waits for it, and blocks later dispatch', async () => {
  const { run, registry, router, runs } = setup()
  const outcome = router.dispatch('t1', 'peer', 'work')
  expect(await registry.revoke(run, 'grant')).toBe(true)
  expect(await outcome).toEqual({ status: 'revoked' })
  expect(await router.dispatch('t2', 'peer', 'work')).toEqual({ status: 'denied' })
  expect(runs).toEqual(['t1'])
})

test('a result arriving after the handoff lapses fails closed', async () => {
  const { router, handoff, pending } = setup()
  const outcome = router.dispatch('t1', 'peer', 'work')
  handoff.valid = false
  pending.get('t1')!.resolve('late')
  expect(await outcome).toEqual({ status: 'revoked' })
})

test('disconnect aborts in-flight work and is not retried elsewhere', async () => {
  const { router, runs } = setup()
  const outcome = router.dispatch('t1', 'peer', 'work')
  expect(await router.disconnect('peer')).toBe(true)
  expect(await outcome).toEqual({ status: 'disconnected' })
  expect(await router.dispatch('t2', 'peer', 'work')).toEqual({ status: 'denied' })
  expect(router.dispatch('t1', 'peer', 'work')).rejects.toThrow('duplicate task id')
  expect(runs).toEqual(['t1'])
})

test('a transport failure reports failed without re-dispatch', async () => {
  const { router, pending, runs } = setup()
  const outcome = router.dispatch('t1', 'peer', 'work')
  pending.get('t1')!.reject(new Error('boom'))
  expect(await outcome).toEqual({ status: 'failed' })
  expect(runs).toEqual(['t1'])
})
