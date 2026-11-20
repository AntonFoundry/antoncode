import { expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { createNodeTlsCloseAck } from '../src/node-tls-close-ack.ts'

class FakeSocket extends EventEmitter {
  destroyed = false
  destroys = 0
  constructor(private readonly onDestroy?: () => void) { super() }

  destroy(): this {
    this.destroyed = true
    this.destroys++
    this.onDestroy?.()
    return this
  }
}

test('observes synchronous close during destroy and memoizes even across reentry', async () => {
  const close = createNodeTlsCloseAck(1000)
  let nested: Promise<true> | undefined
  const socket = new FakeSocket(() => { nested = close(socket); socket.emit('close') })
  const result = close(socket)
  expect(nested).toBe(result)
  expect(await result).toBe(true)
  expect(close(socket)).toBe(result)
  expect(socket.destroys).toBe(1)
  expect(socket.listenerCount('close')).toBe(0)
})

test('end, destroyed, and another socket closing do not acknowledge closure', async () => {
  const close = createNodeTlsCloseAck(1000)
  const socket = new FakeSocket()
  const other = new FakeSocket()
  let acknowledged = false
  const result = close(socket).then(() => { acknowledged = true })
  const otherResult = close(other)
  socket.emit('end')
  other.emit('close')
  expect(await otherResult).toBe(true)
  expect(socket.destroyed).toBe(true)
  expect(acknowledged).toBe(false)
  socket.emit('close')
  await result
  expect(acknowledged).toBe(true)
})

test('timeout removes the listener and late close cannot turn rejection into success', async () => {
  const close = createNodeTlsCloseAck(1)
  const socket = new FakeSocket()
  const result = close(socket)
  await expect(result).rejects.toThrow('TLS socket closure was not acknowledged')
  expect(socket.listenerCount('close')).toBe(0)
  socket.emit('close')
  expect(close(socket)).toBe(result)
  await expect(result).rejects.toThrow('TLS socket closure was not acknowledged')
  expect(socket.destroys).toBe(1)
})

test('sanitizes destroy errors and rejects invalid timeout configuration', async () => {
  const socket = new FakeSocket(() => { throw new Error('private detail') })
  await expect(createNodeTlsCloseAck(1000)(socket)).rejects.toThrow(/^TLS socket closure was not acknowledged$/)
  expect(socket.listenerCount('close')).toBe(0)
  for (const duration of [0, -1, NaN, Infinity, 1.5, 2_147_483_648]) {
    expect(() => createNodeTlsCloseAck(duration)).toThrow(RangeError)
  }
})
