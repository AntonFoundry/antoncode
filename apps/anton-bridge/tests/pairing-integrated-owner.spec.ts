import { expect, test } from 'bun:test'
import { X509Certificate } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { readNodeTlsSocketFacts } from '../src/node-tls-socket-facts.ts'
import { createOfflineConnectionRegistry } from '../src/offline-connection-registry.ts'
import { openPairingCoordinatorV2 } from '../src/pairing-coordinator-v2.ts'
import type { PinGrantV2, PinLedgerV2 } from '../src/pairing-ledger-v2.ts'
import { emptyPinLedgerV2 } from '../src/pairing-restart-v2.ts'

// Public dummy certificates: fake sockets supply the carrier facts; there is no handshake.
const host = new X509Certificate(readFileSync(new URL('fixtures/offline-pin.pem', import.meta.url)))
const peerDer = Buffer.from(host.raw)
peerDer[13] = 2
const peer = new X509Certificate(peerDer)
const pins = {
  local: 'bc38c721ba97cd16597b5ad16ae4ca22706b2a9ab1a06fa70b258efabc526de9',
  peer: '85856bb5621598cdaae617a834bbf926ee4aa25419cd4225b93e4de430af4487',
}
const now = Date.UTC(2025, 0, 1)
const grant: PinGrantV2 = {
  version: 2, id: 'grant', hostId: 'host', peerId: 'peer', hostLeafSha256: pins.local, peerLeafSha256: pins.peer,
  role: 'device', scope: 'pairing', issuedAt: now, expiresAt: now + 60_000,
}

class FakeSocket extends EventEmitter {
  authorized = true
  authorizationError = null
  destroyed = false
  readyState = 'open'
  readable = true
  writable = true
  readonly terminating = Promise.withResolvers<undefined>()
  getProtocol() { return 'TLSv1.3' }
  getX509Certificate() { return host }
  getPeerX509Certificate() { return peer }
  destroy() { this.destroyed = true; this.terminating.resolve(undefined) }
}

for (const pending of ['socket', 'work'] as const) {
  test(`owner gates held enrollment and revocation until the exact ${pending} acknowledges`, async () => {
    const socket = new FakeSocket()
    const impostor = new FakeSocket()
    const run = Object.freeze({})
    const registry = createOfflineConnectionRegistry(run, 5_000)
    const insert = Promise.withResolvers<undefined>()
    const remove = Promise.withResolvers<undefined>()
    const removalStaged = Promise.withResolvers<undefined>()
    const work = Promise.withResolvers<true>()
    const workStarted = Promise.withResolvers<undefined>()
    let record = emptyPinLedgerV2('host')
    const { owner, access } = await openPairingCoordinatorV2({
      hostId: 'host', now: () => now,
      closeGrantConnections: id => registry.revoke(run, id),
      closeConnections: () => registry.revoke(run, grant.id),
      verifyCarrier: (carrier: FakeSocket) => {
        const facts = readNodeTlsSocketFacts(carrier, pins, now)
        if (facts === undefined) return undefined
        return {
          hostId: 'host', peerId: 'peer', role: 'device',
          hostLeafSha256: facts.local.sha256, peerLeafSha256: facts.peer.sha256,
          hostNotBefore: facts.local.notBefore, hostNotAfter: facts.local.notAfter,
          peerNotBefore: facts.peer.notBefore, peerNotAfter: facts.peer.notAfter,
        }
      },
      store: { async update(replace: (current: unknown) => PinLedgerV2): Promise<true> {
        const prior = record
        record = replace(record)
        if (record.grants.length > prior.grants.length) await insert.promise
        if (record.grants.length < prior.grants.length) {
          removalStaged.resolve(undefined)
          await remove.promise
        }
        return true
      } },
    })
    const attempt = access.redeem(owner.confirm(socket, grant), socket)
    expect(record.grants).toEqual([grant])
    expect(access.bind(socket, grant.id, grant.scope)).toBeUndefined()
    insert.resolve(undefined)
    expect(await attempt).toBe(true)
    const reference = access.bind(socket, grant.id, grant.scope)!
    const tracked = registry.track(run, grant.id, socket, () => {
      workStarted.resolve(undefined)
      return work.promise
    })
    const allows = (candidate: FakeSocket) => tracked(run, grant.id, candidate) && access.allows(reference, candidate, grant.scope)
    expect(allows(socket)).toBe(true)
    expect(access.allows(reference, impostor, grant.scope)).toBe(false)
    expect(allows(impostor)).toBe(false)
    socket.authorized = false
    expect(allows(socket)).toBe(false)
    socket.authorized = true

    let acknowledged = false
    const revoked = owner.revoke(grant.id).then(() => { acknowledged = true })
    expect(allows(socket)).toBe(false)
    await Promise.all([socket.terminating.promise, workStarted.promise, removalStaged.promise])
    expect(tracked(run, grant.id, socket)).toBe(false)
    // Neither EOF nor another socket closing acknowledges the registered socket.
    socket.emit('end')
    impostor.emit('close')
    remove.resolve(undefined)
    if (pending === 'socket') work.resolve(true)
    else socket.emit('close')
    await new Promise<void>((resolve) => { setImmediate(resolve) })
    expect(acknowledged).toBe(false)
    if (pending === 'socket') socket.emit('close')
    else work.resolve(true)
    await revoked
    expect(acknowledged).toBe(true)
    expect(access.bind(impostor, grant.id, grant.scope)).toBeUndefined()
    await owner.close()
    expect(record.marker).toBe('clean')
  })
}
