import { expect, test } from 'bun:test'
import type { PinGrantV2 } from '../src/pairing-ledger-v2.ts'
import { createPairingHandoffV2, type PairingCarrierIdentity } from '../src/pairing-handoff-v2.ts'
import { emptyPinLedgerV2, openPinLedgerV2, type PinLedgerV2Store } from '../src/pairing-restart-v2.ts'

const grant: PinGrantV2 = {
  version: 2, id: 'grant', hostId: 'host', peerId: 'peer', hostLeafSha256: 'a'.repeat(64),
  peerLeafSha256: 'b'.repeat(64), role: 'device', scope: 'pairing', issuedAt: 10, expiresAt: 20,
}
const identity: PairingCarrierIdentity = {
  hostId: grant.hostId, peerId: grant.peerId, hostLeafSha256: grant.hostLeafSha256,
  peerLeafSha256: grant.peerLeafSha256, role: grant.role,
  hostNotBefore: 9, hostNotAfter: 21, peerNotBefore: 9, peerNotAfter: 21,
}

async function fixture() {
  let stored: unknown = emptyPinLedgerV2('host')
  let barrier: Promise<void> | undefined
  const store: PinLedgerV2Store = {
    async update(replace) {
      stored = replace(stored)
      await barrier
      return true
    },
  }
  const open = () => openPinLedgerV2({ hostId: 'host', store, closeConnections: async () => true })
  const run = await open()
  let time = 10
  const carrier = {}
  const evidence = new WeakMap<object, PairingCarrierIdentity>([[carrier, identity]])
  const evaluatorFor = (owner: typeof run) => createPairingHandoffV2({
    run: owner, verifyCarrier: (candidate: object) => evidence.get(candidate), now: () => time,
  })
  return { run, open, carrier, evidence, evaluatorFor, evaluator: evaluatorFor(run),
    setTime: (value: number) => { time = value }, hold: (value: Promise<void>) => { barrier = value } }
}

test('requires acknowledgement, exact carrier, and requested scope at handoff', async () => {
  const { run, evaluator, carrier, hold, evidence } = await fixture()
  const ack = Promise.withResolvers<undefined>()
  hold(ack.promise)
  const inserting = run.insert(grant)
  expect(evaluator.bind(carrier, grant.id, grant.scope)).toBeUndefined()
  ack.resolve(undefined)
  await inserting
  const reference = evaluator.bind(carrier, grant.id, grant.scope)!
  expect(evaluator.allows(reference, carrier, grant.scope)).toBe(true)
  expect(evaluator.allows({ id: grant.id }, carrier, grant.scope)).toBe(false)
  expect(evaluator.bind({}, grant.id, grant.scope)).toBeUndefined()
  const other = {}
  evidence.set(other, identity)
  expect(evaluator.allows(reference, other, grant.scope)).toBe(false)
  expect(evaluator.allows(reference, carrier, 'owner')).toBe(false)
})

test.each([
  ['hostId', 'another-host'], ['peerId', 'another-peer'], ['hostLeafSha256', 'c'.repeat(64)],
  ['peerLeafSha256', 'd'.repeat(64)], ['role', 'owner'], ['hostNotAfter', 10], ['peerNotAfter', 10],
  ['hostNotBefore', 11], ['peerNotBefore', 11], ['peerNotAfter', Number.POSITIVE_INFINITY],
] as const)('rechecks trusted carrier %s at each handoff', async (field, value) => {
  const { run, evaluator, carrier, evidence } = await fixture()
  await run.insert(grant)
  const reference = evaluator.bind(carrier, grant.id, grant.scope)!
  evidence.set(carrier, { ...identity, [field]: value })
  expect(evaluator.bind(carrier, grant.id, grant.scope)).toBeUndefined()
  expect(evaluator.allows(reference, carrier, grant.scope)).toBe(false)
})

test('denies at expiry and latches closed on clock rollback', async () => {
  const { run, evaluator, carrier, setTime } = await fixture()
  await run.insert(grant)
  setTime(9)
  expect(evaluator.bind(carrier, grant.id, grant.scope)).toBeUndefined()
  setTime(10)
  const reference = evaluator.bind(carrier, grant.id, grant.scope)!
  expect(evaluator.allows(reference, carrier, grant.scope)).toBe(true)
  setTime(20)
  expect(evaluator.allows(reference, carrier, grant.scope)).toBe(false)
  setTime(19)
  expect(evaluator.allows(reference, carrier, grant.scope)).toBe(false)
  setTime(20)
  expect(evaluator.bind(carrier, grant.id, grant.scope)).toBeUndefined()
})

test('rejects old references across revoke, identical reinsertion and reopen', async () => {
  const { run, evaluator, carrier, open, evaluatorFor, hold } = await fixture()
  await run.insert(grant)
  const reference = evaluator.bind(carrier, grant.id, grant.scope)!
  const ack = Promise.withResolvers<undefined>()
  hold(ack.promise)
  const revoking = run.revoke(grant.id)
  expect(evaluator.allows(reference, carrier, grant.scope)).toBe(false)
  ack.resolve(undefined)
  await revoking
  await run.insert(grant)
  expect(evaluator.allows(reference, carrier, grant.scope)).toBe(false)
  const current = evaluator.bind(carrier, grant.id, grant.scope)!
  await run.close()
  expect(evaluator.allows(current, carrier, grant.scope)).toBe(false)
  const reopened = evaluatorFor(await open())
  expect(reopened.allows(current, carrier, grant.scope)).toBe(false)
  expect(reopened.bind(carrier, grant.id, grant.scope)).toBeDefined()
})
