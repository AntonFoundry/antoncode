/** Offline host grant ledger. No ingress, credentials, or storage provider. */
import type { PairingGrant } from './pairing-lifecycle.ts'

export interface PairingLedger {
  readonly version: 1
  readonly hostId: string
  readonly generation: number
  readonly marker: 'clean' | 'armed'
  readonly grants: readonly PairingGrant[]
}

/**
 * Serialize a single read/replace of the authoritative record. Run the pure callback
 * once against the current record and acknowledge only after durable replacement.
 * A rejection can have committed. The caller must not retry an ambiguous write.
 * This contract does not implement cross-process ownership or rollback detection.
 */
export interface PairingLedgerStore {
  update(replace: (current: unknown) => PairingLedger): Promise<true>
}

const MAX_GRANTS = 64
const MAX_FIELD_LENGTH = 1024

function unavailable(): never { throw new Error('pairing ledger unavailable') }

function bounded(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_FIELD_LENGTH
}

function nonnegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return unavailable()
  return value as Record<string, unknown>
}

function grantFrom(value: unknown, hostId: string): PairingGrant {
  const { id, hostId: owner, peerId, publicKey, scope, issuedAt, expiresAt } = record(value)
  if (owner !== hostId || !bounded(id) || !bounded(peerId) || !bounded(publicKey) || !bounded(scope)
    || !nonnegativeInteger(issuedAt) || !nonnegativeInteger(expiresAt) || expiresAt <= issuedAt) return unavailable()
  return Object.freeze({ id, hostId, peerId, publicKey, scope, issuedAt, expiresAt })
}

function ledgerFrom(value: unknown, hostId: string): PairingLedger {
  const { version, hostId: owner, generation, marker, grants } = record(value)
  if (version !== 1 || owner !== hostId || !nonnegativeInteger(generation)
    || (marker !== 'clean' && marker !== 'armed') || !Array.isArray(grants) || grants.length > MAX_GRANTS) return unavailable()
  const checked = Array.from(grants, grant => grantFrom(grant, hostId))
  if (new Set(checked.map(grant => grant.id)).size !== checked.length) return unavailable()
  return Object.freeze({ version, hostId, generation, marker, grants: Object.freeze(checked) })
}

/**
 * Build an empty ledger for explicit offline provisioning. Do not replace missing,
 * corrupt, or armed storage on startup; those states require separate reconciliation.
 * @param hostId - Owner identity for this ledger.
 * @returns Empty clean record, not written to storage by this function.
 */
export function emptyPairingLedger(hostId: string): PairingLedger {
  if (!bounded(hostId)) return unavailable()
  return Object.freeze({ version: 1, hostId, generation: 0, marker: 'clean', grants: Object.freeze([]) })
}

/**
 * Acquire one offline run. No grants are returned until the armed marker commits.
 * An abandoned run stays armed and cannot reopen automatically. Callers must stop
 * admission and complete connection invalidation before acknowledging shutdown.
 * @param options - Existing owner ledger, async store, and shutdown barrier.
 * @returns Process-local run operations; snapshots are data, not authorization.
 */
export async function openPairingLedger(options: {
  hostId: string
  store: PairingLedgerStore
  closeConnections: () => Promise<true>
}) {
  const { hostId, store, closeConnections } = options
  if (!bounded(hostId)) return unavailable()

  async function commit(replace: (ledger: PairingLedger) => PairingLedger): Promise<PairingLedger> {
    let next: PairingLedger | undefined
    try {
      const acknowledged = await store.update((current) => {
        if (next !== undefined) return unavailable()
        next = replace(ledgerFrom(current, hostId))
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

  function update(replace: (ledger: PairingLedger) => PairingLedger): Promise<PairingLedger> {
    return commit((ledger) => {
      if (ledger.marker !== 'armed' || ledger.generation !== generation) return unavailable()
      return replace(ledger)
    })
  }

  return {
    snapshot: (): readonly PairingGrant[] => {
      if (state !== 'active') return unavailable()
      return current.grants
    },
    insert: (grant: PairingGrant) => exclusive(async () => {
      const checked = grantFrom(grant, hostId)
      current = await update((ledger) => {
        if (ledger.grants.length >= MAX_GRANTS || ledger.grants.some(item => item.id === checked.id)) return unavailable()
        return Object.freeze({ ...ledger, grants: Object.freeze([...ledger.grants, checked]) })
      })
    }),
    revoke: (id: string) => exclusive(async () => {
      if (!bounded(id)) return unavailable()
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
