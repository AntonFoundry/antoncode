import { expect, test } from 'bun:test'
import { openPairingCoordinatorV2 } from '../src/pairing-coordinator-v2.ts'
import type { PinGrantV2, PinLedgerV2 } from '../src/pairing-ledger-v2.ts'
import { emptyPinLedgerV2 } from '../src/pairing-restart-v2.ts'

const grant: PinGrantV2 = Object.freeze({
  version: 2, id: 'grant', hostId: 'host', peerId: 'peer', hostLeafSha256: 'a'.repeat(64),
  peerLeafSha256: 'b'.repeat(64), role: 'device', scope: 'pairing', issuedAt: 1, expiresAt: 100,
})
const carrier = Object.freeze({})
const identity = { ...grant, hostNotBefore: 1, peerNotBefore: 1, hostNotAfter: 100, peerNotAfter: 100 }

function fixture() {
  let record = emptyPinLedgerV2('host')
  let barrier: (() => Promise<void>) | undefined
  return {
    hold(next: () => Promise<void>) { barrier = next },
    open: () => openPairingCoordinatorV2({
      hostId: 'host', now: () => 2, closeConnections: () => Promise.resolve(true),
      verifyCarrier: input => input === carrier ? identity : undefined,
      store: { async update(replace: (current: unknown) => PinLedgerV2): Promise<true> {
        record = replace(record)
        const wait = barrier
        barrier = undefined
        await wait?.()
        return true
      } },
    }),
  }
}

test('consumes exact consent once and gates handoff until insertion is acknowledged', async () => {
  const f = fixture()
  const { owner, access } = await f.open()
  const held = Promise.withResolvers<undefined>()
  f.hold(() => held.promise)
  const ticket = owner.confirm(carrier, grant)
  expect(await access.redeem({}, carrier)).toBe(false)
  const attempt = access.redeem(ticket, carrier)
  expect(access.bind(carrier, grant.id, grant.scope)).toBeUndefined()
  expect(await access.redeem(ticket, carrier)).toBe(false)
  held.resolve(undefined)
  expect(await attempt).toBe(true)
  const ref = access.bind(carrier, grant.id, grant.scope)!
  expect(access.allows(ref, carrier, grant.scope)).toBe(true)
  await owner.revoke(grant.id)
  expect(access.allows(ref, carrier, grant.scope)).toBe(false)
  expect(await access.redeem(ticket, carrier)).toBe(false)
})

test('cancellation gates all handoffs through acknowledged removal, including old references', async () => {
  const f = fixture()
  const { owner, access } = await f.open()
  expect(await access.redeem(owner.confirm(carrier, grant), carrier)).toBe(true)
  const ref = access.bind(carrier, grant.id, grant.scope)!
  const second = { ...grant, id: 'second' }
  const insert = Promise.withResolvers<undefined>()
  const remove = Promise.withResolvers<undefined>()
  const entered = Promise.withResolvers<undefined>()
  f.hold(() => insert.promise)
  const attempt = access.redeem(owner.confirm(carrier, second), carrier)
  owner.cancel()
  f.hold(() => { entered.resolve(undefined); return remove.promise })
  insert.resolve(undefined)
  await entered.promise
  expect(access.allows(ref, carrier, grant.scope)).toBe(false)
  expect(access.bind(carrier, second.id, grant.scope)).toBeUndefined()
  remove.resolve(undefined)
  expect(await attempt).toBe(false)
  expect(access.allows(ref, carrier, grant.scope)).toBe(false)
  await owner.close()
  const reopened = await f.open()
  expect(reopened.access.bind(carrier, second.id, grant.scope)).toBeUndefined()
  expect(reopened.access.bind(carrier, grant.id, grant.scope)).toBeDefined()
})

for (const phase of ['insert', 'remove']) {
  test(`ambiguous ${phase} keeps the run and reopen closed`, async () => {
    const f = fixture()
    const { owner, access } = await f.open()
    const held = Promise.withResolvers<undefined>()
    f.hold(() => held.promise)
    const attempt = access.redeem(owner.confirm(carrier, grant), carrier)
    if (phase === 'remove') {
      owner.cancel()
      f.hold(() => Promise.reject(new Error('private diagnostics')))
      held.resolve(undefined)
    } else held.reject(new Error('private diagnostics'))
    await expect(attempt).rejects.toThrow('V2 pairing coordinator unavailable')
    expect(access.bind(carrier, grant.id, grant.scope)).toBeUndefined()
    await expect(owner.close()).rejects.toThrow()
    await expect(f.open()).rejects.toThrow()
  })
}
