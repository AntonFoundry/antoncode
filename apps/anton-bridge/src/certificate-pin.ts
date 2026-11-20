import { createHash, timingSafeEqual, X509Certificate } from 'node:crypto'

/**
 * Compare a single DER certificate with an independently verified SHA-256 pin.
 * This does not verify TLS key possession, certificate signatures or peer roles,
 * collect owner consent, or authorize the peer.
 * @param der - exactly one DER certificate, not PEM or a chain.
 * @param pin - exactly 64 hexadecimal characters, without separators.
 * @param nowMs - caller-supplied epoch milliseconds for the validity check.
 * @returns true only for an exact pin match in the certificate validity interval.
 */
export function matchesCertificatePin(der: Uint8Array, pin: string, nowMs: number): boolean {
  if (pin.length !== 64 || /[^0-9a-f]/i.test(pin) || !Number.isSafeInteger(nowMs)) return false
  try {
    const bytes = Buffer.from(der)
    const certificate = new X509Certificate(bytes)
    // X509Certificate can parse PEM or ignore trailing bytes; neither is one DER certificate.
    if (!certificate.raw.equals(bytes)) return false
    const from = Date.parse(certificate.validFrom)
    const until = Date.parse(certificate.validTo)
    if (!(from <= nowMs && nowMs < until)) return false
    const digest = createHash('sha256').update(certificate.raw).digest()
    return timingSafeEqual(digest, Buffer.from(pin, 'hex'))
  } catch {
    return false
  }
}
