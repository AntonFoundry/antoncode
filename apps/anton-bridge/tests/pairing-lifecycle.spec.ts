import { describe, expect, it } from 'vitest'
import { createPairingLifecycle, type PairingGrant, type PairingTranscript } from '../src/pairing-lifecycle.ts'

const peer = { peerId: 'peer', publicKey: 'public', transportIdentity: 'verified-transport', peerNonce: 'nonce', scope: 'task' }

function setup() {
  const state = {
    time: 100, nonce: 0, readFails: false, insertFails: false, revokeFails: false, invalidateFails: false, disableFails: false,
  }
  const grants = new Map<string, PairingGrant>()
  const invalidated: string[] = []
  const adapters = {
    hostId: 'host', invitationMs: 10, grantMs: 20,
    clock: () => state.time,
    entropy: () => `test-${++state.nonce}`,
    verifyProof: (expected: PairingTranscript, proof: PairingTranscript) => JSON.stringify(expected) === JSON.stringify(proof),
    store: {
      read(id: string) { if (state.readFails) throw new Error('private diagnostic'); return grants.get(id) },
      insert(grant: PairingGrant) {
        if (state.insertFails || grants.has(grant.id)) throw new Error('private diagnostic')
        grants.set(grant.id, grant)
        return true as const
      },
      revoke(id: string) { if (state.revokeFails) throw new Error('private diagnostic'); grants.delete(id); return true as const },
    },
    invalidate(id: string) { invalidated.push(id); if (state.invalidateFails) throw new Error('private diagnostic'); return true as const },
    invalidateAll() { invalidated.push('all'); if (state.disableFails) throw new Error('private diagnostic'); return true as const },
  }
  const lifecycle = createPairingLifecycle(adapters)
  function invitation() {
    lifecycle.owner.enable()
    const transcript = lifecycle.owner.invite(peer)
    lifecycle.owner.confirm(transcript)
    return transcript
  }
  function enroll() {
    const transcript = invitation()
    return lifecycle.redeem(transcript.invitationId, transcript)
  }
  return { state, adapters, lifecycle, grants, invalidated, invitation, enroll }
}

describe('offline pairing lifecycle', () => {
  it('requires enablement and confirmation of the actual local transcript', () => {
    const { lifecycle } = setup()
    expect(() => lifecycle.owner.invite(peer)).toThrow('pairing disabled')
    lifecycle.owner.enable()
    const invitation = lifecycle.owner.invite(peer)
    expect(() => lifecycle.owner.confirm({ ...invitation })).toThrow('invitation unavailable')
    expect(() => lifecycle.redeem(invitation.invitationId, invitation)).toThrow('invitation unavailable')
    lifecycle.owner.confirm(invitation)
    const grant = lifecycle.redeem(invitation.invitationId, invitation)
    expect(grant.id).not.toBe(invitation.invitationId)
    expect(() => lifecycle.redeem(invitation.invitationId, invitation)).toThrow('invitation unavailable')
    expect(lifecycle.authorize(grant.id, peer.peerId, peer.publicKey, peer.scope)).toBe(true)
    expect(lifecycle.authorize(grant.id, peer.peerId, peer.publicKey, 'owner')).toBe(false)
    expect(lifecycle.authorize(grant.id, peer.peerId, 'other-key', peer.scope)).toBe(false)
  })

  it.each(['hostId', 'peerId', 'publicKey', 'transportIdentity', 'peerNonce', 'scope', 'invitationId'] as const)(
    'consumes a confirmed invitation when proof substitutes %s', (field) => {
      const { lifecycle, invitation, grants } = setup()
      const transcript = invitation()
      expect(() => lifecycle.redeem(transcript.invitationId, { ...transcript, [field]: 'other' })).toThrow('proof rejected')
      expect(() => lifecycle.redeem(transcript.invitationId, transcript)).toThrow('invitation unavailable')
      expect(grants.size).toBe(0)
    },
  )

  it('rejects reentrant redemption during verification and commits once', () => {
    const { adapters, grants } = setup()
    const lifecycle = createPairingLifecycle({ ...adapters, verifyProof(transcript, proof: PairingTranscript) {
      expect(() => lifecycle.redeem(transcript.invitationId, proof)).toThrow('pairing unavailable')
      return true
    } })
    lifecycle.owner.enable()
    const transcript = lifecycle.owner.invite(peer)
    lifecycle.owner.confirm(transcript)
    lifecycle.redeem(transcript.invitationId, transcript)
    expect(grants.size).toBe(1)
  })

  it('rejects invitation expiry at equality, cancellation, and restart', () => {
    const { state, lifecycle, invitation, adapters } = setup()
    const expired = invitation()
    state.time = expired.expiresAt
    expect(() => lifecycle.redeem(expired.invitationId, expired)).toThrow('invitation unavailable')
    const cancelled = invitation()
    lifecycle.owner.cancel()
    expect(() => lifecycle.redeem(cancelled.invitationId, cancelled)).toThrow('invitation unavailable')
    const pending = invitation()
    const restarted = createPairingLifecycle(adapters)
    restarted.owner.enable()
    expect(() => restarted.redeem(pending.invitationId, pending)).toThrow('invitation unavailable')
  })

  it.each(['expiry', 'revoke'] as const)('removes authority at %s and rejects after restart', (mode) => {
    const { state, adapters, lifecycle, invalidated, enroll } = setup()
    const grant = enroll()
    if (mode === 'expiry') state.time = grant.expiresAt
    else lifecycle.owner.revoke(grant.id)
    expect(lifecycle.authorize(grant.id, peer.peerId, peer.publicKey, peer.scope)).toBe(false)
    expect(invalidated).toEqual([grant.id])
    const restarted = createPairingLifecycle(adapters)
    restarted.owner.enable()
    expect(restarted.authorize(grant.id, peer.peerId, peer.publicKey, peer.scope)).toBe(false)
  })

  it.each(['revokeFails', 'invalidateFails', 'readFails'] as const)('latches closed on %s', (fault) => {
    const { state, lifecycle, invalidated, enroll } = setup()
    const grant = enroll()
    state[fault] = true
    const authorize = () => lifecycle.authorize(grant.id, peer.peerId, peer.publicKey, peer.scope)
    expect(fault === 'readFails' ? authorize : () => lifecycle.owner.revoke(grant.id)).toThrow('pairing unavailable')
    if (fault !== 'readFails') expect(invalidated).toEqual([grant.id])
    state[fault] = false
    expect(() => lifecycle.owner.enable()).toThrow('pairing unavailable')
    expect(authorize).toThrow('pairing unavailable')
  })

  it('does not issue a grant if proof verification spans the expiry boundary', () => {
    const { state, adapters, grants } = setup()
    const lifecycle = createPairingLifecycle({ ...adapters, verifyProof(transcript: PairingTranscript) {
      state.time = transcript.expiresAt
      return true
    } })
    lifecycle.owner.enable()
    const transcript = lifecycle.owner.invite(peer)
    lifecycle.owner.confirm(transcript)
    expect(() => lifecycle.redeem(transcript.invitationId, transcript)).toThrow('proof rejected')
    expect(grants.size).toBe(0)
  })

  it('disables admission, cancels pending enrollment and invalidates all connections once', () => {
    const { lifecycle, enroll, invitation, invalidated } = setup()
    const grant = enroll()
    const pending = invitation()
    lifecycle.owner.disable()
    lifecycle.owner.disable()
    expect(invalidated).toEqual(['all'])
    expect(lifecycle.authorize(grant.id, peer.peerId, peer.publicKey, peer.scope)).toBe(false)
    lifecycle.owner.enable()
    expect(() => lifecycle.redeem(pending.invitationId, pending)).toThrow('invitation unavailable')
    expect(lifecycle.authorize(grant.id, peer.peerId, peer.publicKey, peer.scope)).toBe(true)
  })

  it('latches closed and sanitizes failure to invalidate all connections', () => {
    const { state, lifecycle, enroll } = setup()
    enroll()
    state.disableFails = true
    expect(() => lifecycle.owner.disable()).toThrow(/^pairing unavailable$/)
    expect(() => lifecycle.owner.enable()).toThrow(/^pairing unavailable$/)
  })

  it.each([1, 2])('sanitizes entropy failure at generation %s', (failure) => {
    const { adapters, grants } = setup()
    let generated = 0
    const lifecycle = createPairingLifecycle({ ...adapters, entropy() {
      if (++generated === failure) throw new Error('private entropy diagnostic')
      return 'test-id'
    } })
    lifecycle.owner.enable()
    const attempt = () => {
      const transcript = lifecycle.owner.invite(peer)
      lifecycle.owner.confirm(transcript)
      return lifecycle.redeem(transcript.invitationId, transcript)
    }
    expect(attempt).toThrow(/^pairing unavailable$/)
    expect(() => lifecycle.owner.enable()).toThrow(/^pairing unavailable$/)
    expect(grants.size).toBe(0)
  })

  it('rejects missing and asynchronous insert acknowledgements at runtime', () => {
    for (const result of [undefined, Promise.resolve(true)]) {
      const { adapters } = setup()
      const lifecycle = createPairingLifecycle({ ...adapters, store: { ...adapters.store,
        insert: () => result as true,
      } })
      lifecycle.owner.enable()
      const transcript = lifecycle.owner.invite(peer)
      lifecycle.owner.confirm(transcript)
      expect(() => lifecycle.redeem(transcript.invitationId, transcript)).toThrow(/^pairing unavailable$/)
    }
  })

  it('latches closed on an observed clock rollback', () => {
    const { state, lifecycle, enroll } = setup()
    const grant = enroll()
    state.time--
    expect(() => lifecycle.authorize(grant.id, peer.peerId, peer.publicKey, peer.scope)).toThrow('pairing unavailable')
    state.time++
    expect(() => lifecycle.authorize(grant.id, peer.peerId, peer.publicKey, peer.scope)).toThrow('pairing unavailable')
  })

  it('consumes the invitation and returns no grant when insertion fails', () => {
    const { state, lifecycle, invitation, grants } = setup()
    const transcript = invitation()
    state.insertFails = true
    expect(() => lifecycle.redeem(transcript.invitationId, transcript)).toThrow('pairing unavailable')
    expect(grants.size).toBe(0)
    expect(() => lifecycle.redeem(transcript.invitationId, transcript)).toThrow('pairing unavailable')
  })
})
