import { expect, test } from 'bun:test'
import { emptyPairingLedger, openPairingLedger } from '../src/pairing-restart.ts'
import type { PairingLedgerStore } from '../src/pairing-restart.ts'

const grant = { id: 'grant', hostId: 'host', peerId: 'peer', publicKey: 'key', scope: 'test', issuedAt: 0, expiresAt: 10 }

function fixture(initial: unknown = emptyPairingLedger('host')) {
  let ledger = initial
  let failure: 'before' | 'after' | undefined
  const store: PairingLedgerStore = {
    async update(replace) {
      const next = replace(structuredClone(ledger))
      if (failure === 'before') throw new Error('private storage diagnostic')
      ledger = structuredClone(next)
      if (failure === 'after') throw new Error('private storage diagnostic')
      return true
    },
  }
  return {
    open: (closeConnections: () => Promise<true> = async () => true) => openPairingLedger({ hostId: 'host', store, closeConnections }),
    fail: (mode?: typeof failure) => { failure = mode },
    read: () => ledger,
  }
}

test('arms before returning, disarms after closure, and increments generation on restart', async () => {
  const f = fixture()
  const run = await f.open(async () => {
    expect(f.read()).toMatchObject({ marker: 'armed' })
    expect(() => run.snapshot()).toThrow('pairing ledger unavailable')
    return true
  })
  expect(f.read()).toMatchObject({ marker: 'armed', generation: 1 })
  await expect(f.open()).rejects.toThrow('pairing ledger unavailable')
  await run.insert(grant)
  expect(run.snapshot()).toEqual([grant])
  expect(Object.isFrozen(run.snapshot()[0])).toBe(true)
  await run.close()
  expect(f.read()).toMatchObject({ marker: 'clean' })
  const next = await f.open()
  expect(f.read()).toMatchObject({ marker: 'armed', generation: 2 })
  expect(next.snapshot()).toEqual([grant])
  await expect(run.revoke(grant.id)).rejects.toThrow('pairing ledger unavailable')
})

for (const operation of ['insert', 'revoke'] as const) {
  for (const outcome of ['before', 'after'] as const) {
    test(`${operation} ambiguity (${outcome}) blocks both this run and restart`, async () => {
      const f = fixture()
      const run = await f.open()
      if (operation === 'revoke') await run.insert(grant)
      f.fail(outcome)
      await expect(operation === 'insert' ? run.insert(grant) : run.revoke(grant.id)).rejects.toThrow(/^pairing ledger unavailable$/)
      expect(() => run.snapshot()).toThrow('pairing ledger unavailable')
      await expect(run.close()).rejects.toThrow('pairing ledger unavailable')
      f.fail()
      await expect(f.open()).rejects.toThrow('pairing ledger unavailable')
    })
  }
}

test('ambiguous startup never returns a run and armed startup cannot retry', async () => {
  const f = fixture()
  f.fail('after')
  await expect(f.open()).rejects.toThrow('pairing ledger unavailable')
  f.fail()
  await expect(f.open()).rejects.toThrow('pairing ledger unavailable')
})

test('failed shutdown barrier leaves the run armed', async () => {
  const f = fixture()
  const run = await f.open(async () => { throw new Error('private close diagnostic') })
  await expect(run.close()).rejects.toThrow(/^pairing ledger unavailable$/)
  await expect(f.open()).rejects.toThrow('pairing ledger unavailable')
})

test('ambiguous clean write admits no old run; reopen requires the clean record actually committed', async () => {
  const f = fixture()
  const run = await f.open()
  f.fail('after')
  await expect(run.close()).rejects.toThrow('pairing ledger unavailable')
  expect(() => run.snapshot()).toThrow('pairing ledger unavailable')
  f.fail()
  const next = await f.open()
  expect(next.snapshot()).toEqual([])
})

test('rejects malformed, foreign, oversized, duplicate and exhausted records without replacing them', async () => {
  const base = emptyPairingLedger('host')
  for (const bad of [null, { ...base, version: 2 }, { ...base, hostId: 'other' }, { ...base, marker: 'broken' },
    { ...base, generation: Number.MAX_SAFE_INTEGER }, { ...base, grants: [grant, grant] },
    { ...base, grants: Array(65).fill(grant) }, { ...base, grants: [{ ...grant, expiresAt: 0 }] },
    { ...base, grants: [{ ...grant, scope: 'x'.repeat(1025) }] }]) {
    const f = fixture(bad)
    await expect(f.open()).rejects.toThrow('pairing ledger unavailable')
    expect(f.read()).toBe(bad)
  }
})

test('does not open or expose a run before the asynchronous store acknowledges', async () => {
  const ledger = emptyPairingLedger('host')
  const barrier = Promise.withResolvers<true>()
  let opened = false
  const opening = openPairingLedger({ hostId: 'host', closeConnections: async () => true,
    store: { update(replace) { expect(replace(ledger).marker).toBe('armed'); return barrier.promise } } })
    .then((run) => { opened = true; return run })
  expect(opened).toBe(false)
  barrier.resolve(true)
  expect((await opening).snapshot()).toEqual([])
})

test('cannot mutate a different generation', async () => {
  let ledger: unknown = emptyPairingLedger('host')
  const run = await openPairingLedger({ hostId: 'host', closeConnections: async () => true,
    store: { async update(replace) { ledger = replace(ledger); return true } } })
  ledger = { ...emptyPairingLedger('host'), marker: 'armed', generation: 2 }
  await expect(run.insert(grant)).rejects.toThrow('pairing ledger unavailable')
  expect(ledger).toMatchObject({ generation: 2, grants: [] })
  expect(() => run.snapshot()).toThrow('pairing ledger unavailable')
})
