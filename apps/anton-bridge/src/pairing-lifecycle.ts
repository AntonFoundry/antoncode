/** Unwired offline enrollment lifecycle; none of these operations authenticate a transport. */
export interface PairingTranscript {
  readonly version: 1
  readonly hostId: string
  readonly peerId: string
  readonly publicKey: string
  readonly transportIdentity: string
  readonly peerNonce: string
  readonly scope: string
  readonly invitationId: string
  readonly expiresAt: number
}

export interface PairingGrant {
  readonly id: string
  readonly hostId: string
  readonly peerId: string
  readonly publicKey: string
  readonly scope: string
  readonly issuedAt: number
  readonly expiresAt: number
}

/** Synchronous committed operations for one host. Exceptions must never be treated as success. */
export interface PairingStore {
  read(id: string): PairingGrant | undefined
  /** Insert an unused ID atomically, or throw; never overwrite an existing grant. */
  insert(grant: PairingGrant): true
  /** Durably remove a grant from admission. Repeated removal must be safe. */
  revoke(id: string): true
}

interface Options<Proof> {
  hostId: string
  invitationMs: number
  grantMs: number
  clock: () => number
  /** Supply fresh, unpredictable unique values across instances of this host. */
  entropy: () => string
  verifyProof: (transcript: PairingTranscript, proof: Proof) => boolean
  store: PairingStore
  /** Synchronously invalidate the grant's authority and close its connections, or throw. */
  invalidate: (id: string) => true
  /** Close all connections for this lifecycle without deleting durable grants. */
  invalidateAll: () => true
}

type Peer = Pick<PairingTranscript, 'peerId' | 'publicKey' | 'transportIdentity' | 'peerNonce' | 'scope'>

/**
 * Create a disabled lifecycle. Give `owner` only to a trusted local consent surface.
 * Adapters are synchronous, and reentrant lifecycle calls fail closed.
 * @param options - Host binding, lifetimes, and offline dependency adapters.
 * @returns Separate owner, enrollment, and post-authentication authorization operations.
 */
export function createPairingLifecycle<Proof>(options: Options<Proof>) {
  const { hostId, invitationMs, grantMs, clock, entropy, verifyProof, store, invalidate, invalidateAll } = options
  if (!hostId || ![invitationMs, grantMs].every(ms => Number.isSafeInteger(ms) && ms > 0)) {
    throw new Error('invalid pairing configuration')
  }
  let enabled = false
  let faulted = false
  let busy = false
  let lastTime = 0
  let pending: { transcript: PairingTranscript; confirmed: boolean } | undefined

  function exclusive<T>(fn: () => T): T {
    if (busy || faulted) throw new Error('pairing unavailable')
    busy = true
    try { return fn() } finally { busy = false }
  }

  function failClosed(): never {
    enabled = false
    pending = undefined
    faulted = true
    throw new Error('pairing unavailable')
  }

  function now(): number {
    let time: number
    try { time = clock() } catch { return failClosed() }
    if (!Number.isSafeInteger(time) || time < lastTime) return failClosed()
    lastTime = time
    return time
  }

  function deadline(time: number, lifetime: number): number {
    const end = time + lifetime
    if (!Number.isSafeInteger(end)) return failClosed()
    return end
  }

  function freshId(): string {
    let id: string
    try { id = entropy() } catch { return failClosed() }
    if (typeof id !== 'string' || id.length === 0) return failClosed()
    return id
  }

  function revoke(id: string): void {
    // Attempt both actions even if one fails; never acknowledge incomplete revocation.
    let failed = false
    try { failed = store.revoke(id) !== true } catch { failed = true }
    try { if (invalidate(id) !== true) failed = true } catch { failed = true }
    if (failed) failClosed()
  }

  return {
    owner: {
      enable: () => exclusive(() => { enabled = true }),
      disable: () => exclusive(() => {
        if (!enabled) return
        enabled = false
        pending = undefined
        let closed: true
        try { closed = invalidateAll() } catch { return failClosed() }
        if (closed !== true) failClosed()
      }),
      invite: (peer: Peer) => exclusive((): PairingTranscript => {
        if (!enabled) throw new Error('pairing disabled')
        const time = now()
        if (pending && time < pending.transcript.expiresAt) throw new Error('invitation already pending')
        pending = undefined
        const { peerId, publicKey, transportIdentity, peerNonce, scope } = peer
        if (![peerId, publicKey, transportIdentity, peerNonce, scope].every(value => value.length > 0)) {
          throw new Error('invalid pairing transcript')
        }
        const invitationId = freshId()
        const transcript = Object.freeze({ version: 1 as const, hostId, peerId, publicKey,
          transportIdentity, peerNonce, scope, invitationId, expiresAt: deadline(time, invitationMs) })
        pending = { transcript, confirmed: false }
        return transcript
      }),
      // The local owner confirms the exact displayed immutable transcript, not a peer-supplied flag.
      confirm: (transcript: PairingTranscript) => exclusive(() => {
        if (pending?.transcript !== transcript || now() >= transcript.expiresAt) {
          throw new Error('invitation unavailable')
        }
        pending.confirmed = true
      }),
      cancel: () => exclusive(() => { pending = undefined }),
      revoke: (id: string) => exclusive(() => { revoke(id) }),
    },
    redeem: (id: string, proof: Proof) => exclusive((): PairingGrant => {
      if (!enabled || pending?.transcript.invitationId !== id) throw new Error('invitation unavailable')
      const { transcript, confirmed } = pending
      if (now() >= transcript.expiresAt) {
        pending = undefined
        throw new Error('invitation unavailable')
      }
      if (!confirmed) throw new Error('invitation unavailable')
      pending = undefined
      let verified: boolean
      try { verified = verifyProof(transcript, proof) } catch { throw new Error('pairing proof rejected') }
      const issuedAt = now()
      if (verified !== true || issuedAt >= transcript.expiresAt) throw new Error('pairing proof rejected')
      const grantId = freshId()
      if (grantId === id) return failClosed()
      const grant = Object.freeze({ id: grantId, hostId, peerId: transcript.peerId, publicKey: transcript.publicKey,
        scope: transcript.scope, issuedAt, expiresAt: deadline(issuedAt, grantMs) })
      let inserted: true
      try { inserted = store.insert(grant) } catch { return failClosed() }
      if (inserted !== true) return failClosed()
      return grant
    }),
    // Call at each protected handoff with identity supplied by a future authenticated carrier.
    authorize: (id: string, peerId: string, publicKey: string, scope: string) => exclusive((): boolean => {
      if (!enabled) return false
      let grant: PairingGrant | undefined
      try { grant = store.read(id) } catch { return failClosed() }
      if (!grant || grant.id !== id || grant.hostId !== hostId) return false
      const time = now()
      if (!Number.isSafeInteger(grant.issuedAt) || !Number.isSafeInteger(grant.expiresAt)
        || grant.issuedAt < 0 || time < grant.issuedAt) return failClosed()
      if (time >= grant.expiresAt) {
        revoke(id)
        return false
      }
      return grant.peerId === peerId && grant.publicKey === publicKey && grant.scope === scope
    }),
  }
}
