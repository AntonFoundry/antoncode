import { expect, test } from 'bun:test'
import { startBonjourCandidates } from '../src/bonjour-candidates.ts'

const row = { kind: 'upsert', id: 'a', host: 'Anton-1.Local.', port: 43742, ttlMs: 20 }

function setup(enabled?: boolean) {
  let time = 0
  let receive: ((record: unknown) => void) | undefined
  let subscriptions = 0
  let stops = 0
  const state = startBonjourCandidates({ enabled, now: () => time, feed: {
    subscribe(update) {
      subscriptions++
      receive = update
      return () => { stops++ }
    },
  } })
  return { ...state, emit: (record: unknown) => receive?.(record), time: (next: number) => { time = next },
    counts: () => [subscriptions, stops] }
}

test('does not subscribe without explicit opt-in', () => {
  const state = setup()
  state.stop()
  expect(state.counts()).toEqual([0, 0])
  expect(state.snapshot()).toEqual([])
})

test('normalizes hostname, refreshes by feed ID, and expires at the deadline', () => {
  const state = setup(true)
  state.emit(row)
  expect(state.snapshot()).toEqual([{ id: 'a', host: 'anton-1.local', port: 43742, expiresAt: 20 }])
  state.time(15)
  state.emit({ ...row, host: '2001:db8::1' })
  state.time(34)
  expect(state.snapshot()).toEqual([{ id: 'a', host: '2001:db8::1', port: 43742, expiresAt: 35 }])
  state.time(35)
  expect(state.snapshot()).toEqual([])
})

test('rejects malformed endpoint, ID, port and lifetime data', () => {
  const state = setup(true)
  for (const host of ['https://anton.local', 'name.local:80', 'a..local', '-name.local', 'name.example',
    'name.local/path', 'name.local@localhost', '[::1]', 'fe80::1%en0', '127.1', ' name.local']) {
    state.emit({ ...row, host })
  }
  for (const port of [0, 65536, 1.5, '80', NaN]) state.emit({ ...row, port })
  for (const ttlMs of [0, -1, 1.5, Infinity]) state.emit({ ...row, ttlMs })
  state.emit({ ...row, id: 'x'.repeat(129) })
  state.emit({ ...row, id: 'a\n' })
  state.emit(null)
  expect(state.snapshot()).toEqual([])
  state.emit({ ...row, host: '192.0.2.2' })
  expect(state.snapshot()[0]?.host).toBe('192.0.2.2')
})

test('caps TTL and evicts least recently observed hints at capacity', () => {
  const state = setup(true)
  for (let i = 0; i < 64; i++) state.emit({ ...row, id: `a${i}`, ttlMs: 900_000 })
  state.emit({ ...row, id: 'a0' })
  state.emit(row)
  expect(state.snapshot()).toHaveLength(64)
  expect(state.snapshot().some(candidate => candidate.id === 'a0')).toBe(true)
  expect(state.snapshot().some(candidate => candidate.id === 'a1')).toBe(false)
  state.time(120_000)
  expect(state.snapshot()).toEqual([])
})

test('removes by exact feed ID and stops idempotently', () => {
  const state = setup(true)
  state.emit(row)
  state.emit({ ...row, id: 'b' })
  state.emit({ kind: 'remove', id: 'a' })
  expect(state.snapshot().map(candidate => candidate.id)).toEqual(['b'])
  state.stop()
  state.stop()
  state.emit(row)
  expect(state.counts()).toEqual([1, 1])
  expect(state.snapshot()).toEqual([])
})

test('copies observations and never carries arbitrary metadata or trust flags', () => {
  const state = setup(true)
  const event = { ...row, trusted: true, txt: { token: 'fixture' } }
  state.emit(event)
  event.host = 'changed.local'
  const first = state.snapshot()[0]!
  expect(first).toEqual({ id: 'a', host: 'anton-1.local', port: 43742, expiresAt: 20 })
  expect(state.snapshot()[0]).not.toBe(first)
  state.time(10)
  state.snapshot()
  state.time(9)
  expect(state.snapshot()).toEqual([])
})
