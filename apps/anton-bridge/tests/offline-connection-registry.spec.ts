import { EventEmitter } from 'node:events'
import { expect, test } from 'bun:test'
import { createOfflineConnectionRegistry } from '../src/offline-connection-registry.ts'

class FakeSocket extends EventEmitter {
  constructor(private readonly onDestroy: () => void = () => {}) { super() }
  destroy(): void { this.onDestroy() }
}

for (const first of ['socket', 'work'] as const) {
  test(`gates immediately and waits for both acknowledgments (${first} first)`, async () => {
    const run = {}
    const registry = createOfflineConnectionRegistry(run, 1000)
    const work = Promise.withResolvers<true>()
    const started = Promise.withResolvers<undefined>()
    let destroyed = 0
    let assertGated = () => {}
    const socket = new FakeSocket(() => { destroyed++; assertGated() })
    const check = registry.track(run, 'a', socket, () => {
      started.resolve(undefined)
      return work.promise
    })
    const sibling = new FakeSocket()
    const siblingCheck = registry.track(run, 'b', sibling, async () => true as const)
    expect(check(run, 'a', socket)).toBe(true)
    expect(check({}, 'a', socket)).toBe(false)
    expect(check(run, 'b', socket)).toBe(false)
    expect(check(run, 'a', sibling)).toBe(false)
    expect(() => registry.track(run, 'b', socket, async () => true as const)).toThrow()
    await expect(registry.revoke({}, 'a')).rejects.toThrow('connection revocation denied')
    assertGated = () => { expect(check(run, 'a', socket)).toBe(false) }
    const action = registry.revoke(run, 'a')
    expect(registry.revoke(run, 'a')).toBe(action)
    expect(destroyed).toBe(1)
    expect(siblingCheck(run, 'b', sibling)).toBe(true)
    expect(() => registry.track(run, 'a', new FakeSocket(), async () => true as const)).toThrow()
    await started.promise
    let done = false
    void action.then(() => { done = true })
    if (first === 'socket') socket.emit('close')
    else work.resolve(true)
    await Promise.resolve()
    await Promise.resolve()
    expect(done).toBe(false)
    if (first === 'socket') work.resolve(true)
    else socket.emit('close')
    expect(await action).toBe(true)
  })
}

test('keeps the grant gated after failed work acknowledgment and waits for closure', async () => {
  const run = {}
  const registry = createOfflineConnectionRegistry(run, 1000)
  const socket = new FakeSocket()
  const work = Promise.withResolvers<true>()
  const started = Promise.withResolvers<undefined>()
  const check = registry.track(run, 'a', socket, () => { started.resolve(undefined); return work.promise })
  const action = registry.revoke(run, 'a')
  const rejected = action.catch((error: unknown) => error)
  await started.promise
  work.reject(new Error('private detail'))
  socket.emit('close')
  expect(await rejected).toEqual(new Error('connection teardown was not acknowledged'))
  expect(check(run, 'a', socket)).toBe(false)
  expect(registry.revoke(run, 'a')).toBe(action)
})
