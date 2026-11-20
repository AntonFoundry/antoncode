import { expect, test } from 'bun:test'
import { emptyPairingLedger } from '../src/pairing-restart.ts'
import { emptyPinLedgerV2, openPinLedgerV2, type PinLedgerV2Store } from '../src/pairing-restart-v2.ts'

const grant = {
  version: 2, id: 'grant', hostId: 'host', peerId: 'peer', hostLeafSha256: 'a'.repeat(64),
  peerLeafSha256: 'b'.repeat(64), role: 'device', scope: 'pairing', issuedAt: 1, expiresAt: 3,
}

function fixture(initial: unknown = emptyPinLedgerV2('host')) {
  let record = JSON.stringify(initial)
  let afterWrite: () => Promise<void> = async () => {}
  let writes = 0
  const store: PinLedgerV2Store = {
    async update(replace) {
      record = JSON.stringify(replace(JSON.parse(record)))
      writes++
      await afterWrite()
      return true
    },
  }
  return {
    open: () => openPinLedgerV2({ hostId: 'host', store, closeConnections: async () => true }),
    read: () => record,
    writes: () => writes,
    hold: (barrier: () => Promise<void>) => { afterWrite = barrier },
  }
}

test('persists both pins across clean reopen, then persists removal', async () => {
  const f = fixture()
  const run = await f.open()
  await run.insert(grant)
  await run.close()
  const reopened = await f.open()
  expect(JSON.parse(f.read())).toMatchObject({ generation: 2, marker: 'armed' })
  expect(reopened.snapshot()).toEqual([grant])
  expect(() => run.snapshot()).toThrow('unavailable')
  await reopened.revoke('grant')
  await reopened.close()
  expect((await f.open()).snapshot()).toEqual([])
})

test('does not expose pending data before durable acknowledgement', async () => {
  const f = fixture()
  const run = await f.open()
  const ack = Promise.withResolvers<undefined>()
  f.hold(() => ack.promise)
  const insert = run.insert(grant)
  expect(JSON.parse(f.read()).grants).toEqual([grant])
  expect(() => run.snapshot()).toThrow('unavailable')
  await expect(run.revoke('grant')).rejects.toThrow('unavailable')
  ack.resolve(undefined)
  await insert
  expect(run.snapshot()).toEqual([grant])
})

test('refuses V1, mixed, foreign and armed records without replacement', async () => {
  const valid = emptyPinLedgerV2('host')
  for (const value of [emptyPairingLedger('host'), { ...valid, grants: [grant, { ...grant, version: 1 }] },
    { ...valid, hostId: 'other' }, { ...valid, marker: 'armed' }]) {
    const f = fixture(value)
    await expect(f.open()).rejects.toThrow('unavailable')
    expect(f.writes()).toBe(0)
    expect(f.read()).toBe(JSON.stringify(value))
  }
})

test('rejects invalid and duplicate grants without modifying the armed record', async () => {
  for (const invalid of [{ ...grant, version: 1 }, { ...grant, peerLeafSha256: 'bad' }, grant]) {
    const f = fixture()
    const run = await f.open()
    await run.insert(grant)
    const original = f.read()
    await expect(run.insert(invalid)).rejects.toThrow('unavailable')
    expect(f.writes()).toBe(2)
    expect(f.read()).toBe(original)
  }
})

for (const operation of ['insert', 'revoke'] as const) {
  test(`ambiguous ${operation} closes the run and refuses dirty reopen`, async () => {
    const f = fixture()
    const run = await f.open()
    if (operation === 'revoke') await run.insert(grant)
    f.hold(async () => { throw new Error('private diagnostic') })
    await expect(operation === 'insert' ? run.insert(grant) : run.revoke('grant'))
      .rejects.toThrow(/^V2 pairing ledger unavailable$/)
    expect(() => run.snapshot()).toThrow('unavailable')
    const original = f.read()
    expect(JSON.parse(original).grants).toEqual(operation === 'insert' ? [grant] : [])
    await expect(f.open()).rejects.toThrow('unavailable')
    expect(f.read()).toBe(original)
  })
}
