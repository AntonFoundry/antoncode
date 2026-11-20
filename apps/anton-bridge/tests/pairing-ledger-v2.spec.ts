import { expect, test } from 'bun:test'
import { validatePinGrantV2, validatePinLedgerV2 } from '../src/pairing-ledger-v2.ts'

const grant = {
  version: 2, id: 'grant', hostId: 'host', peerId: 'peer', hostLeafSha256: 'a'.repeat(64),
  peerLeafSha256: 'b'.repeat(64), role: 'device', scope: 'pairing', issuedAt: 10, expiresAt: 20,
}
const ledger = { version: 2, hostId: 'host', generation: 1, marker: 'armed', grants: [grant] }

test('preserves exact pins and armed state in detached immutable records', () => {
  const input = structuredClone(ledger)
  const checked = validatePinLedgerV2(input, 'host')
  expect(checked).toEqual(ledger)
  expect(Object.isFrozen(checked)).toBe(true)
  expect(Object.isFrozen(checked.grants)).toBe(true)
  expect(Object.isFrozen(checked.grants[0])).toBe(true)
  input.grants[0]!.peerLeafSha256 = 'c'.repeat(64)
  expect(checked.grants[0]?.peerLeafSha256).toBe(grant.peerLeafSha256)
})

test('rejects legacy and mixed records without modifying any input', () => {
  const legacy = { ...ledger, version: 1, grants: [] }
  const mixed = { ...ledger, grants: [grant, { ...grant, version: 1 }] }
  const unknown = { ...ledger, future: true }
  for (const input of [legacy, mixed, unknown]) {
    const before = JSON.stringify(input)
    expect(() => validatePinLedgerV2(input, 'host')).toThrow('invalid V2 pairing ledger data')
    expect(JSON.stringify(input)).toBe(before)
  }
})

test.each([
  { hostLeafSha256: 'A'.repeat(64) }, { peerLeafSha256: 'b'.repeat(63) + '\n' },
  { peerLeafSha256: grant.hostLeafSha256 }, { peerId: 'host' }, { hostId: 'other' },
  { role: 'owner' }, { scope: '*' }, { issuedAt: 20 }, { issuedAt: -0 },
  { expiresAt: 10 + 86_400_001 }, { expiresAt: Number.POSITIVE_INFINITY }, { expiresAt: 15.5 },
  { publicKey: 'legacy' }, { id: 'x'.repeat(129) },
])('rejects invalid grant shape %j at both validation boundaries', (patch) => {
  const invalid = { ...grant, ...patch }
  expect(() => validatePinGrantV2(invalid, 'host')).toThrow()
  expect(() => validatePinLedgerV2({ ...ledger, grants: [invalid] }, 'host')).toThrow()
})

test('enforces inclusive storage bounds and rejects duplicate, sparse or decorated arrays', () => {
  const grants = Array.from({ length: 64 }, (_, index) => ({ ...grant, id: `grant-${index}` }))
  expect(validatePinLedgerV2({ ...ledger, grants }, 'host').grants).toHaveLength(64)
  for (const invalid of [[...grants, grant], [grant, grant], Array(1), Object.assign([grant], { extra: true })]) {
    expect(() => validatePinLedgerV2({ ...ledger, grants: invalid }, 'host')).toThrow()
  }
})

test('rejects accessors without invoking them and rejects a foreign ledger', () => {
  const input = { ...ledger, get grants() { throw new Error('getter was called') } }
  expect(() => validatePinLedgerV2(input, 'host')).toThrow('invalid V2 pairing ledger data')
  expect(() => validatePinLedgerV2(ledger, 'other')).toThrow()
})
