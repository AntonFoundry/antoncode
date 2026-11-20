import { expect, test } from 'bun:test'
import { emptyPairingLedger, openPairingLedger } from '../src/pairing-restart.ts'
import type { PairingLedger, PairingLedgerStore } from '../src/pairing-restart.ts'

const grant = { id: 'grant', hostId: 'host', peerId: 'peer', publicKey: 'key', scope: 'test', issuedAt: 0, expiresAt: 10 }

test('handoff waits for acknowledged insertion and rejects claims from a closed generation', async () => {
  let persisted: PairingLedger = emptyPairingLedger('host')
  const written = Promise.withResolvers<undefined>()
  const acknowledge = Promise.withResolvers<undefined>()
  let hold = false
  const store: PairingLedgerStore = {
    async update(replace) {
      persisted = replace(persisted)
      if (hold) {
        written.resolve(undefined)
        await acknowledge.promise
      }
      return true
    },
  }
  const open = () => openPairingLedger({ hostId: 'host', store, closeConnections: async () => true })
  let run = await open()
  type Claim = { generation: number; grantId: string }
  // Test-only stand-in for an authenticated connection binding. A snapshot
  // supplies grant data, not an identity proof or a transport authorization.
  const handoff = (claim: Claim): boolean => {
    if (persisted.generation !== claim.generation) return false
    let grants: ReturnType<typeof run.snapshot>
    try { grants = run.snapshot() } catch { return false }
    return grants.some(item => item.id === claim.grantId)
  }
  const original = { generation: persisted.generation, grantId: grant.id }
  expect(handoff(original)).toBe(false)
  hold = true
  const inserting = run.insert(grant)
  await written.promise
  try {
    expect(persisted.grants).toEqual([grant])
    expect(handoff(original)).toBe(false)
  } finally {
    hold = false
    acknowledge.resolve(undefined)
    await inserting
  }
  expect(handoff(original)).toBe(true)
  await run.close()
  expect(handoff(original)).toBe(false)
  run = await open()
  const current = { ...original, generation: persisted.generation }
  expect(current.generation).toBe(original.generation + 1)
  expect(handoff(original)).toBe(false)
  expect(handoff(current)).toBe(true)
  await run.revoke(grant.id)
  expect(handoff(current)).toBe(false)
  await run.close()
})
