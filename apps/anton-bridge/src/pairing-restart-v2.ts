/** Offline V2 durable ledger lifecycle; snapshots confer no authority. */
import { validatePinGrantV2, validatePinLedgerV2, type PinGrantV2, type PinLedgerV2 } from './pairing-ledger-v2.ts'

/** Single-owner adapter; serialize the callback and acknowledge only durable replacement.
 * A thrown callback must leave storage unchanged. An adapter rejection can have committed;
 * do not automatically retry it. This interface does not provide cross-process ownership.
 */
export interface PinLedgerV2Store {
  update(replace: (current: unknown) => PinLedgerV2): Promise<true>
}

function unavailable(): never { throw new Error('V2 pairing ledger unavailable') }

/** Build an empty record for explicit provisioning, not startup recovery.
 * @param hostId - expected ledger owner.
 * @returns validated, detached empty ledger.
 */
export function emptyPinLedgerV2(hostId: string): PinLedgerV2 {
  return validatePinLedgerV2({ version: 2, hostId, generation: 0, marker: 'clean', grants: [] }, hostId)
}

/**
 * Acquire one offline run. No grants are returned until the armed marker commits.
 * An abandoned run stays armed and cannot reopen automatically. Callers must stop
 * admission and complete connection invalidation before acknowledging shutdown.
 * @param options - Existing owner ledger, async store, and shutdown barrier.
 * @returns Process-local run operations; snapshots are data, not authorization.
 */
export async function openPinLedgerV2(options: {
  hostId: string
  store: PinLedgerV2Store
  closeConnections: () => Promise<true>
}) {
  const { hostId, store, closeConnections } = options
  emptyPinLedgerV2(hostId)

  async function commit(replace: (ledger: PinLedgerV2) => PinLedgerV2): Promise<PinLedgerV2> {
    let next: PinLedgerV2 | undefined
    try {
      const acknowledged = await store.update((current) => {
        if (next !== undefined) return unavailable()
        next = validatePinLedgerV2(replace(validatePinLedgerV2(current, hostId)), hostId)
        return next
      })
      if (acknowledged !== true || next === undefined) return unavailable()
      return next
    } catch { return unavailable() }
  }

  let current = await commit((ledger) => {
    if (ledger.marker !== 'clean' || ledger.generation === Number.MAX_SAFE_INTEGER) return unavailable()
    return Object.freeze({ ...ledger, marker: 'armed', generation: ledger.generation + 1 })
  })
  const generation = current.generation
  let state: 'active' | 'busy' | 'closed' | 'faulted' = 'active'

  async function exclusive<T>(operation: () => Promise<T>): Promise<T> {
    if (state !== 'active') return unavailable()
    state = 'busy'
    try { return await operation() } catch {
      state = 'faulted'
      return unavailable()
    } finally {
      if (state === 'busy') state = 'active'
    }
  }

  function update(replace: (ledger: PinLedgerV2) => PinLedgerV2): Promise<PinLedgerV2> {
    return commit((ledger) => {
      if (ledger.marker !== 'armed' || ledger.generation !== generation) return unavailable()
      return replace(ledger)
    })
  }

  return {
    snapshot: (): readonly PinGrantV2[] => {
      if (state !== 'active') return unavailable()
      return current.grants
    },
    insert: (grant: PinGrantV2) => exclusive(async () => {
      const checked = validatePinGrantV2(grant, hostId)
      current = await update((ledger) => {
        return Object.freeze({ ...ledger, grants: Object.freeze([...ledger.grants, checked]) })
      })
    }),
    revoke: (id: string) => exclusive(async () => {
      if (!id || id.length > 128 || /[^A-Za-z0-9_-]/u.test(id)) return unavailable()
      current = await update(ledger => Object.freeze({ ...ledger,
        grants: Object.freeze(ledger.grants.filter(grant => grant.id !== id)) }))
    }),
    close: () => exclusive(async () => {
      if (await closeConnections() !== true) return unavailable()
      await update(ledger => Object.freeze({ ...ledger, marker: 'clean' }))
      state = 'closed'
    }),
  }
}
