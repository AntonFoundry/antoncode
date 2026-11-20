import { expect, test } from 'bun:test'
import { openPairingCoordinatorV2 } from '../src/pairing-coordinator-v2.ts'
import type { PinGrantV2, PinLedgerV2 } from '../src/pairing-ledger-v2.ts'
import { validatePairingTranscript, type PairingTranscript, type PairingTranscriptEvidence } from '../src/pairing-transcript.ts'
import { emptyPinLedgerV2 } from '../src/pairing-restart-v2.ts'

const grant: PinGrantV2 = Object.freeze({
  version: 2, id: 'grant', hostId: 'host', peerId: 'peer', hostLeafSha256: 'a'.repeat(64),
  peerLeafSha256: 'b'.repeat(64), role: 'device', scope: 'pairing', issuedAt: 1, expiresAt: 100,
})
const carrier = Object.freeze({})
const identity = { ...grant, hostNotBefore: 1, peerNotBefore: 1, hostNotAfter: 100, peerNotAfter: 100 }

function fixture(
  closeGrantConnections: (id: string) => Promise<true> = async () => true,
  closeConnections: () => Promise<true> = async () => true,
  verifyTranscript?: () => PairingTranscriptEvidence | undefined,
  now = () => 2,
) {
  let record = emptyPinLedgerV2('host')
  let barrier: (() => Promise<void>) | undefined
  return {
    hold(next: () => Promise<void>) { barrier = next },
    marker: () => record.marker,
    open: () => openPairingCoordinatorV2({
      hostId: 'host', now, closeGrantConnections, closeConnections, verifyTranscript,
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

for (const action of ['revoke', 'close'] as const) {
  test(`${action} gates immediately and drains held enrollment before acknowledgement`, async () => {
    const f = fixture()
    const { owner, access } = await f.open()
    expect(await access.redeem(owner.confirm(carrier, grant), carrier)).toBe(true)
    const ref = access.bind(carrier, grant.id, grant.scope)!
    const next = { ...grant, id: 'next' }
    const insert = Promise.withResolvers<undefined>()
    const removal = Promise.withResolvers<undefined>()
    const removing = Promise.withResolvers<undefined>()
    f.hold(() => insert.promise)
    const attempt = access.redeem(owner.confirm(carrier, next), carrier)
    const disposition = action === 'revoke' ? owner.revoke(grant.id) : owner.close()
    expect(access.allows(ref, carrier, grant.scope)).toBe(false)
    expect(() => owner.confirm(carrier, next)).toThrow()
    f.hold(() => { removing.resolve(undefined); return removal.promise })
    insert.resolve(undefined)
    await removing.promise
    expect(access.bind(carrier, next.id, next.scope)).toBeUndefined()
    removal.resolve(undefined)
    expect(await attempt).toBe(false)
    await disposition
    expect(access.allows(ref, carrier, grant.scope)).toBe(false)
    if (action === 'revoke') await owner.close()
    const reopened = await f.open()
    expect(reopened.access.bind(carrier, next.id, next.scope)).toBeUndefined()
    expect(reopened.access.bind(carrier, grant.id, grant.scope) !== undefined).toBe(action === 'close')
    await reopened.owner.close()
  })
}

test('queued controls reject instead of closing an ambiguously written ledger', async () => {
  const f = fixture()
  const { owner, access } = await f.open()
  const held = Promise.withResolvers<undefined>()
  f.hold(() => held.promise)
  const enrollment = access.redeem(owner.confirm(carrier, grant), carrier)
  const revocation = owner.revoke(grant.id)
  const closing = owner.close()
  const settled = Promise.allSettled([enrollment, revocation, closing])
  held.reject(new Error('private diagnostics'))
  for (const result of await settled) {
    expect(result.status).toBe('rejected')
    if (result.status === 'rejected') expect(String(result.reason)).toBe('Error: V2 pairing coordinator unavailable')
  }
  expect(access.bind(carrier, grant.id, grant.scope)).toBeUndefined()
  await expect(f.open()).rejects.toThrow()
})

for (const first of ['storage', 'closure'] as const) {
  test(`revocation waits for storage and only closes connections for its grant (${first} first)`, async () => {
    const storage = Promise.withResolvers<undefined>()
    const closure = Promise.withResolvers<true>()
    const closing = Promise.withResolvers<string>()
    const other = { ...grant, id: 'other' }
    const connections = new Map([[grant.id, 2], [other.id, 1]])
    const f = fixture(async (id) => {
      closing.resolve(id)
      await closure.promise
      connections.delete(id)
      return true
    })
    const { owner, access } = await f.open()
    expect(await access.redeem(owner.confirm(carrier, grant), carrier)).toBe(true)
    expect(await access.redeem(owner.confirm(carrier, other), carrier)).toBe(true)
    f.hold(() => storage.promise)
    const revoked = owner.revoke(grant.id)
    expect(access.bind(carrier, grant.id, grant.scope)).toBeUndefined()
    expect(await closing.promise).toBe(grant.id)
    if (first === 'storage') storage.resolve(undefined)
    else closure.resolve(true)
    let acknowledged = false
    void revoked.then(() => { acknowledged = true })
    await new Promise<void>((resolve) => { setImmediate(resolve) })
    expect(acknowledged).toBe(false)
    expect(access.bind(carrier, other.id, other.scope)).toBeUndefined()
    storage.resolve(undefined)
    closure.resolve(true)
    await revoked
    expect([...connections]).toEqual([[other.id, 1]])
    expect(access.bind(carrier, grant.id, grant.scope)).toBeUndefined()
    expect(access.bind(carrier, other.id, other.scope)).toBeDefined()
    await owner.close()
  })
}

test.each([true, false])('close cleans up once after a held write faults (cleanup succeeds: %s)', async (succeeds) => {
  const write = Promise.withResolvers<undefined>()
  const started = Promise.withResolvers<undefined>()
  const cleanup = Promise.withResolvers<true>()
  let calls = 0
  const f = fixture(undefined, () => {
    calls++
    started.resolve(undefined)
    return cleanup.promise
  })
  const { owner, access } = await f.open()
  f.hold(() => write.promise)
  const enrollment = access.redeem(owner.confirm(carrier, grant), carrier)
  const closing = owner.close()
  const settled = Promise.allSettled([enrollment, closing])
  expect(owner.close()).toBe(closing)
  expect(calls).toBe(0)
  write.reject(new Error('private storage diagnostics'))
  await started.promise
  expect(owner.close()).toBe(closing)
  expect(calls).toBe(1)
  expect(f.marker()).toBe('armed')
  expect(access.bind(carrier, grant.id, grant.scope)).toBeUndefined()
  if (succeeds) cleanup.resolve(true)
  else cleanup.reject(new Error('private cleanup diagnostics'))
  for (const result of await settled) {
    expect(result.status).toBe('rejected')
    if (result.status === 'rejected') expect(String(result.reason)).toBe('Error: V2 pairing coordinator unavailable')
  }
  expect(owner.close()).toBe(closing)
  expect(calls).toBe(1)
  expect(f.marker()).toBe('armed')
  await expect(f.open()).rejects.toThrow()
})

for (const failure of ['storage', 'closure'] as const) {
  test(`revocation faults closed after ${failure} failure and attempts both operations`, async () => {
    const closed: string[] = []
    const f = fixture(async (id) => {
      closed.push(id)
      if (failure === 'closure') throw new Error('private closure diagnostics')
      return true
    })
    const { owner, access } = await f.open()
    const unrelated = { ...grant, id: 'unrelated' }
    expect(await access.redeem(owner.confirm(carrier, grant), carrier)).toBe(true)
    expect(await access.redeem(owner.confirm(carrier, unrelated), carrier)).toBe(true)
    if (failure === 'storage') f.hold(() => Promise.reject(new Error('private storage diagnostics')))
    await expect(owner.revoke(grant.id)).rejects.toThrow('V2 pairing coordinator unavailable')
    expect(closed).toEqual([grant.id])
    expect(access.bind(carrier, unrelated.id, unrelated.scope)).toBeUndefined()
    await expect(owner.close()).rejects.toThrow()
    await expect(f.open()).rejects.toThrow()
  })
}

const transcript: PairingTranscript = {
  version: 1, purpose: 'enrollment', hostRole: 'host', grant, hostNonce: 'c'.repeat(64), peerNonce: 'd'.repeat(64), deadline: 90,
}

test('validates and detaches exact enrollment data without invoking accessors', () => {
  const input = { ...transcript, grant: { ...grant } }
  const result = validatePairingTranscript(input, 'host')
  input.grant.peerId = 'substitute'
  expect(result.grant.peerId).toBe('peer')
  expect(Object.isFrozen(result)).toBe(true)
  expect(() => validatePairingTranscript({ ...transcript, version: 2 }, 'host')).toThrow()
  expect(() => validatePairingTranscript({ ...transcript, purpose: 'dispatch' }, 'host')).toThrow()
  expect(() => validatePairingTranscript({ ...transcript, hostRole: 'device' }, 'host')).toThrow()
  expect(() => validatePairingTranscript({ ...transcript, peerNonce: transcript.hostNonce }, 'host')).toThrow()
  expect(() => validatePairingTranscript({ ...transcript, deadline: 101 }, 'host')).toThrow()
  const accessor = { ...transcript, get peerNonce(): string { throw new Error('unexpected getter') } }
  expect(() => validatePairingTranscript(accessor, 'host')).toThrow('invalid pairing enrollment transcript')
})

test('requires trusted peer confirmation and consumes exact channel consent once', async () => {
  const channel = {}
  let evidence: PairingTranscriptEvidence | undefined
  const { owner, access } = await fixture(undefined, undefined, () => evidence).open()
  expect(() => owner.confirm(carrier, grant)).toThrow()
  expect(() => owner.confirmTranscript(carrier, transcript)).toThrow()
  evidence = { channel, confirmed: { ...transcript, peerNonce: 'e'.repeat(64) } }
  expect(() => owner.confirmTranscript(carrier, transcript)).toThrow()
  evidence = { channel, confirmed: transcript }
  const ticket = owner.confirmTranscript(carrier, transcript)
  evidence = { channel: {}, confirmed: transcript }
  expect(await access.redeem(ticket, carrier)).toBe(false)
  evidence = { channel, confirmed: transcript }
  expect(await access.redeem(ticket, carrier)).toBe(false)
  expect(() => owner.confirmTranscript(carrier, transcript)).toThrow()
  const fresh = { ...transcript, hostNonce: 'e'.repeat(64), peerNonce: 'f'.repeat(64) }
  evidence = { channel, confirmed: fresh }
  expect(await access.redeem(owner.confirmTranscript(carrier, fresh), carrier)).toBe(true)
  await owner.close()
})

test('removes an acknowledged grant if transcript evidence changes while insertion is held', async () => {
  const channel = {}
  let evidence: PairingTranscriptEvidence = { channel, confirmed: transcript }
  const f = fixture(undefined, undefined, () => evidence)
  const { owner, access } = await f.open()
  const held = Promise.withResolvers<undefined>()
  f.hold(() => held.promise)
  const ticket = owner.confirmTranscript(carrier, transcript)
  const attempt = access.redeem(ticket, carrier)
  expect(access.bind(carrier, grant.id, grant.scope)).toBeUndefined()
  expect(() => owner.confirmTranscript(carrier, transcript)).toThrow()
  expect(await access.redeem(ticket, carrier)).toBe(false)
  evidence = { channel, confirmed: { ...transcript, grant: { ...grant, peerLeafSha256: 'f'.repeat(64) } } }
  held.resolve(undefined)
  expect(await attempt).toBe(false)
  expect(access.bind(carrier, grant.id, grant.scope)).toBeUndefined()
  await owner.close()
})

function numberedTranscript(offset: number): PairingTranscript {
  return { ...transcript, hostNonce: offset.toString(16).padStart(64, '0'), peerNonce: (offset + 1).toString(16).padStart(64, '0') }
}

test('rejects nonce reuse after insertion and revocation, even across roles, grant IDs and channels', async () => {
  let evidence: PairingTranscriptEvidence = { channel: {}, confirmed: transcript }
  const { owner, access } = await fixture(undefined, undefined, () => evidence).open()
  expect(await access.redeem(owner.confirmTranscript(carrier, transcript), carrier)).toBe(true)
  await owner.revoke(grant.id)
  for (const reuse of [transcript, { ...numberedTranscript(1), peerNonce: transcript.hostNonce }]) {
    const changed = { ...reuse, grant: { ...grant, id: 'replacement' } }
    evidence = { channel: {}, confirmed: changed }
    expect(() => owner.confirmTranscript(carrier, changed)).toThrow('coordinator unavailable')
  }
  await owner.close()
})

test('approval burns both nonces through expiry; expired consent cannot redeem or be extended', async () => {
  let now = 2
  let evidence: PairingTranscriptEvidence = { channel: {}, confirmed: transcript }
  const { owner, access } = await fixture(undefined, undefined, () => evidence, () => now).open()
  const ticket = owner.confirmTranscript(carrier, transcript)
  now = transcript.deadline
  expect(await access.redeem(ticket, carrier)).toBe(false)
  const extended = { ...transcript, deadline: grant.expiresAt }
  evidence = { ...evidence, confirmed: extended }
  expect(() => owner.confirmTranscript(carrier, extended)).toThrow('coordinator unavailable')
  const fresh = numberedTranscript(1)
  evidence = { ...evidence, confirmed: fresh }
  expect(() => owner.confirmTranscript(carrier, fresh)).toThrow('coordinator unavailable')
  await owner.close()
})

test('rejects further approval at capacity without evicting even canceled consent', async () => {
  let evidence: PairingTranscriptEvidence = { channel: {}, confirmed: transcript }
  const { owner } = await fixture(undefined, undefined, () => evidence).open()
  for (let i = 0; i < 256; i += 2) {
    const candidate = numberedTranscript(i)
    evidence = { ...evidence, confirmed: candidate }
    owner.confirmTranscript(carrier, candidate)
    owner.cancel()
  }
  for (const offset of [256, 0]) {
    const candidate = numberedTranscript(offset)
    evidence = { ...evidence, confirmed: candidate }
    expect(() => owner.confirmTranscript(carrier, candidate)).toThrow('coordinator unavailable')
  }
  await owner.close()
})
