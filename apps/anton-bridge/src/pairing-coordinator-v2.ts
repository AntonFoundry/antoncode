/** Unwired owner-confirmed enrollment for one exclusive offline V2 ledger run. */
import { createPairingHandoffV2, type PairingCarrierIdentity } from './pairing-handoff-v2.ts'
import { validatePinGrantV2, type PinGrantV2 } from './pairing-ledger-v2.ts'
import { matchesPairingTranscript, validatePairingTranscript, type PairingTranscript, type PairingTranscriptEvidence } from './pairing-transcript.ts'
import { openPinLedgerV2 } from './pairing-restart-v2.ts'

const MAX_TRANSCRIPT_NONCES_PER_RUN = 256

/**
 * Own the ledger and gate every handoff during enrollment, rollback and revocation.
 * The owner capability must not be exposed to peers. Carrier verification must
 * come from outside request data; this coordinator implements no TLS protocol.
 * @param options - Exclusive ledger adapter, connection invalidators, trusted carrier verifier and clock.
 * @returns Separate owner operations and carrier-scoped access operations.
 */
export async function openPairingCoordinatorV2<Carrier extends object>(options: Parameters<typeof openPinLedgerV2>[0] & {
  verifyCarrier: (carrier: Carrier) => PairingCarrierIdentity | undefined
  verifyTranscript?: (carrier: Carrier) => PairingTranscriptEvidence | undefined
  now: () => number
  closeGrantConnections: (id: string) => Promise<true>
}) {
  let connectionClosure: Promise<true> | undefined
  const closeConnections = (): Promise<true> => {
    connectionClosure ??= Promise.resolve().then(() => options.closeConnections())
    return connectionClosure
  }
  const run = await openPinLedgerV2({ ...options, closeConnections })
  let state: 'ready' | 'busy' | 'faulted' | 'closed' = 'ready'
  let mutationDone = Promise.resolve()
  let controlTail = Promise.resolve()
  let controls = 0
  let closing: Promise<void> | undefined
  let canceled = false
  let lastTime = 0
  type Binding = { transcript: PairingTranscript; channel: object }
  let pending: { ticket: object; carrier: Carrier; grant: PinGrantV2; deadline: number; binding?: Binding } | undefined

  function unavailable(): never { throw new Error('V2 pairing coordinator unavailable') }

  function time(): number {
    try {
      const value = options.now()
      if (Number.isSafeInteger(value) && value >= lastTime) {
        lastTime = value
        return value
      }
    } catch { /* Discard clock adapter diagnostics. */ }
    state = 'faulted'
    return unavailable()
  }

  function matches(carrier: Carrier, grant: PinGrantV2, deadline: number): boolean {
    try {
      const identity = options.verifyCarrier(carrier)
      const now = time()
      return identity !== undefined && now < deadline && grant.issuedAt <= now && now < grant.expiresAt
        && identity.hostId === grant.hostId && identity.peerId === grant.peerId && identity.role === grant.role
        && identity.hostLeafSha256 === grant.hostLeafSha256 && identity.peerLeafSha256 === grant.peerLeafSha256
        && [identity.hostNotBefore, identity.hostNotAfter, identity.peerNotBefore, identity.peerNotAfter].every(Number.isSafeInteger)
        && identity.hostNotBefore <= now && identity.peerNotBefore <= now
        && grant.expiresAt <= identity.hostNotAfter && grant.expiresAt <= identity.peerNotAfter
    } catch { return false }
  }

  const handoff = createPairingHandoffV2({ run, verifyCarrier: options.verifyCarrier, now: time })

  function admitting(): boolean { return state === 'ready' && controls === 0 && closing === undefined }

  async function mutate(operation: () => Promise<void>): Promise<void> {
    if (state !== 'ready') return unavailable()
    state = 'busy'
    const done = Promise.withResolvers<void>()
    mutationDone = done.promise
    try { await operation() } catch {
      state = 'faulted'
      return unavailable()
    } finally {
      if (state === 'busy') state = 'ready'
      done.resolve()
    }
  }

  function control(operation: () => Promise<void>): Promise<void> {
    pending = undefined
    canceled = true
    controls++
    const previous = mutationDone
    const result = controlTail.then(async () => {
      await previous
      await mutate(operation)
    }).finally(() => { controls-- })
    controlTail = result.catch(() => {})
    return result
  }

  const verifyTranscript = options.verifyTranscript
  const approvedNonces = new Set<string>()

  function confirms(carrier: Carrier, binding: Binding): boolean {
    try { return matchesPairingTranscript(binding.transcript, binding.channel, verifyTranscript?.(carrier)) }
    catch { return false }
  }

  function confirm(carrier: Carrier, proposed: PinGrantV2 | undefined, transcript?: unknown): object {
    if (!admitting() || pending !== undefined) return unavailable()
    state = 'busy'
    canceled = false
    try {
      const validated = proposed === undefined ? validatePairingTranscript(transcript, options.hostId) : undefined
      const grant = validated?.grant ?? validatePinGrantV2(proposed, options.hostId)
      const deadline = Math.min(time() + 60_000, grant.expiresAt, validated?.deadline ?? Infinity)
      let binding: Binding | undefined
      if (validated !== undefined) {
        const evidence = verifyTranscript?.(carrier)
        const channel = evidence?.channel
        if (typeof channel !== 'object' || channel === null || !matchesPairingTranscript(validated, channel, evidence)) return unavailable()
        binding = { transcript: validated, channel }
      }
      if (!matches(carrier, grant, deadline) || canceled || run.snapshot().some(item => item.id === grant.id)) return unavailable()
      if (validated !== undefined) {
        const { hostNonce, peerNonce } = validated
        // Burn both nonces at approval, across roles and channels; never evict within this run.
        if (approvedNonces.size + 2 > MAX_TRANSCRIPT_NONCES_PER_RUN
          || approvedNonces.has(hostNonce) || approvedNonces.has(peerNonce)) return unavailable()
        approvedNonces.add(hostNonce)
        approvedNonces.add(peerNonce)
      }
      const ticket = Object.freeze({})
      pending = { ticket, carrier, grant, deadline, binding }
      return ticket
    } catch { return unavailable() }
    finally {
      if (state === 'busy') state = 'ready'
    }
  }

  return Object.freeze({
    owner: Object.freeze({
      /** Legacy offline fixture confirmation. Disabled when transcript verification is configured. */
      confirm(carrier: Carrier, proposed: PinGrantV2): object {
        if (verifyTranscript !== undefined) return unavailable()
        return confirm(carrier, proposed)
      },
      /** Confirm peer-confirmed transcript on the exact trusted channel. */
      confirmTranscript(carrier: Carrier, proposed: unknown): object {
        if (verifyTranscript === undefined) return unavailable()
        return confirm(carrier, undefined, proposed)
      },
      /** Cancel the pending ticket or in-flight enrollment; it remains gated through durable removal. */
      cancel(): void { pending = undefined; canceled = true },
      /** Gate admission immediately and remove a grant after earlier mutations settle. */
      revoke(id: string): Promise<void> {
        if (closing !== undefined || state === 'faulted') return Promise.reject(new Error('V2 pairing coordinator unavailable'))
        return control(async () => {
          const [removal, closure] = await Promise.allSettled([
            run.revoke(id),
            Promise.resolve().then(() => options.closeGrantConnections(id)),
          ])
          if (removal.status !== 'fulfilled' || closure.status !== 'fulfilled' || closure.value !== true) unavailable()
        })
      },
      /** Drain mutations and connections without marking an abandoned run clean. */
      abandon(): Promise<void> {
        closing ??= control(async () => {
          state = 'faulted'
          if (await closeConnections() !== true) unavailable()
        }).catch(async () => {
          // A prior mutation may have faulted before the control could start.
          try { await closeConnections() } catch { /* Discard connection adapter diagnostics. */ }
          return unavailable()
        })
        return closing
      },
      /** Await connection cleanup even after a fault; a faulted ledger stays armed and close rejects. */
      close(): Promise<void> {
        closing ??= control(async () => { await run.close(); state = 'closed' }).catch(async () => {
          try { await closeConnections() } catch { /* Discard connection adapter diagnostics. */ }
          return unavailable()
        })
        return closing
      },
    }),
    access: Object.freeze({
      /** Consume the exact ticket once, then await insertion and any required rollback. */
      async redeem(ticket: object, carrier: Carrier): Promise<boolean> {
        if (!admitting() || pending?.ticket !== ticket) return false
        const { grant, carrier: confirmedCarrier, deadline, binding } = pending
        pending = undefined
        canceled = false
        let accepted = false
        await mutate(async () => {
          if (carrier !== confirmedCarrier || (binding !== undefined && !confirms(carrier, binding))
            || !matches(carrier, grant, deadline) || canceled) return
          await run.insert(grant)
          const stillVerified = !canceled && (binding === undefined || confirms(carrier, binding)) && matches(carrier, grant, deadline)
          if (!stillVerified || canceled) {
            await run.revoke(grant.id)
          } else { accepted = true }
        })
        return accepted && admitting()
      },
      /** Bind using the current authenticated carrier and acknowledged grant. */
      bind(carrier: Carrier, id: string, scope: string): object | undefined {
        if (!admitting()) return undefined
        const reference = handoff.bind(carrier, id, scope)
        return admitting() ? reference : undefined
      },
      /** Recheck immediately before a synchronous handoff. */
      allows(reference: object, carrier: Carrier, scope: string): boolean {
        return admitting() && handoff.allows(reference, carrier, scope) && admitting()
      },
    }),
  })
}
