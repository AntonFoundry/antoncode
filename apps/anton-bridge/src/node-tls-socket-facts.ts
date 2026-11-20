import type { TLSSocket } from 'node:tls'
import { X509Certificate } from 'node:crypto'
import { matchesCertificatePin } from './certificate-pin.ts'

/** Socket properties read from the listener-owned Node TLS connection after its secure handshake. */
export type NodeTlsSocketFactsSource = Pick<TLSSocket,
  | 'authorized' | 'authorizationError' | 'destroyed' | 'readable' | 'writable' | 'readyState'
  | 'getProtocol' | 'getX509Certificate' | 'getPeerX509Certificate'>

interface VerifiedLeafFacts {
  readonly sha256: string
  readonly notBefore: number
  readonly notAfter: number
}

function readLeaf(raw: Buffer | undefined, pin: string, nowMs: number): VerifiedLeafFacts | undefined {
  if (raw === undefined || !matchesCertificatePin(raw, pin, nowMs)) return undefined
  const leaf = new X509Certificate(raw)
  return Object.freeze({ sha256: pin, notBefore: Date.parse(leaf.validFrom), notAfter: Date.parse(leaf.validTo) })
}

function isAuthorizedOpen(socket: NodeTlsSocketFactsSource): boolean {
  return socket.authorized === true && socket.authorizationError == null
    && socket.destroyed === false && socket.readyState === 'open'
    && socket.readable === true && socket.writable === true && socket.getProtocol() === 'TLSv1.3'
}

/**
 * Read pinned leaf facts from a trusted, already authenticated Node TLS socket.
 * Call at the synchronous handoff. These facts do not create a grant or establish role, consent, or scope.
 * @param socket - exact socket owned by the carrier, never request payload or forwarded metadata.
 * @param pins - distinct canonical lowercase SHA-256 DER pins from independently verified local trust state.
 * @param nowMs - epoch milliseconds for both leaf validity checks.
 * @returns Immutable matching leaf facts, or undefined on unavailable, unauthorized or mismatched state.
 */
export function readNodeTlsSocketFacts(
  socket: NodeTlsSocketFactsSource,
  pins: { readonly local: string; readonly peer: string },
  nowMs: number,
): Readonly<{ local: VerifiedLeafFacts; peer: VerifiedLeafFacts }> | undefined {
  try {
    const { local: localPin, peer: peerPin } = pins
    if (!/^[0-9a-f]{64}$/.test(localPin) || !/^[0-9a-f]{64}$/.test(peerPin)
      || localPin === peerPin || !isAuthorizedOpen(socket)) return undefined
    const local = readLeaf(socket.getX509Certificate()?.raw, localPin, nowMs)
    const peer = readLeaf(socket.getPeerX509Certificate()?.raw, peerPin, nowMs)
    if (local === undefined || peer === undefined || !isAuthorizedOpen(socket)) return undefined
    return Object.freeze({ local, peer })
  } catch {
    return undefined
  }
}
