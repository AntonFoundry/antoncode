/** Offline handoff checks for one acknowledged V2 ledger run. */
import type { PinGrantV2 } from './pairing-ledger-v2.ts'
import type { openPinLedgerV2 } from './pairing-restart-v2.ts'

/** Identity and leaf validity supplied by a trusted, live carrier, never request fields. */
export interface PairingCarrierIdentity {
  readonly hostId: string
  readonly peerId: string
  readonly hostLeafSha256: string
  readonly peerLeafSha256: string
  readonly role: string
  readonly hostNotBefore: number
  readonly hostNotAfter: number
  readonly peerNotBefore: number
  readonly peerNotAfter: number
}

function inWindow(now: number, from: number, until: number): boolean {
  return Number.isSafeInteger(from) && Number.isSafeInteger(until) && from <= now && now < until
}

/**
 * Bind one evaluator to a single owned ledger run. Its opaque references are
 * process-local, tied to the same carrier and grant snapshot, and never sufficient
 * without freshly verified carrier identity. Every ledger mutation invalidates them.
 * @param options - A live run, synchronous trusted carrier verifier and clock.
 * @returns Synchronous bind and handoff checks; unavailable state denies access.
 */
export function createPairingHandoffV2<Carrier extends object>(options: {
  run: Awaited<ReturnType<typeof openPinLedgerV2>>
  verifyCarrier: (carrier: Carrier) => PairingCarrierIdentity | undefined
  now: () => number
}) {
  const { run, verifyCarrier, now } = options
  const bindings = new WeakMap<object, { carrier: Carrier; grant: PinGrantV2 }>()
  let lastTime = 0
  let faulted = false

  function match(carrier: Carrier, id: string, scope: string): PinGrantV2 | undefined {
    if (faulted) return undefined
    try {
      const identity = verifyCarrier(carrier)
      if (identity === undefined) return undefined
      const time = now()
      if (faulted || !Number.isSafeInteger(time) || time < lastTime) {
        faulted = true
        return undefined
      }
      lastTime = time
      if (!inWindow(time, identity.hostNotBefore, identity.hostNotAfter)
        || !inWindow(time, identity.peerNotBefore, identity.peerNotAfter)) return undefined
      return run.snapshot().find(grant => grant.id === id && grant.scope === scope
        && grant.hostId === identity.hostId && grant.peerId === identity.peerId
        && grant.hostLeafSha256 === identity.hostLeafSha256 && grant.peerLeafSha256 === identity.peerLeafSha256
        && grant.role === identity.role && inWindow(time, grant.issuedAt, grant.expiresAt))
    } catch { return undefined }
  }

  return Object.freeze({
    /** Bind the verified carrier to a current grant; the ID only selects a record. */
    bind(carrier: Carrier, id: string, scope: string): object | undefined {
      const grant = match(carrier, id, scope)
      if (grant === undefined) return undefined
      const reference = Object.freeze({})
      bindings.set(reference, { carrier, grant })
      return reference
    },
    /** Check immediately before a synchronous handoff, never across an await. */
    allows(reference: object, carrier: Carrier, scope: string): boolean {
      const binding = bindings.get(reference)
      return binding !== undefined && binding.carrier === carrier
        && match(carrier, binding.grant.id, scope) === binding.grant
    },
  })
}
