/** Offline data binding; authentication and nonce freshness belong to the trusted carrier. */
import { validatePinGrantV2, type PinGrantV2 } from './pairing-ledger-v2.ts'

export interface PairingTranscript {
  readonly version: 1
  readonly purpose: 'enrollment'
  readonly hostRole: 'host'
  readonly grant: PinGrantV2
  readonly hostNonce: string
  readonly peerNonce: string
  readonly deadline: number
}

/** Trusted adapter evidence of peer confirmation and fresh nonces on the exact channel. */
export interface PairingTranscriptEvidence {
  readonly channel: object
  readonly confirmed: unknown
}

const keys = ['version', 'purpose', 'hostRole', 'grant', 'hostNonce', 'peerNonce', 'deadline'] as const

/**
 * Validate and detach the exact data the owner and peer confirm.
 * @param value - Decoded transcript data, not channel evidence.
 * @param hostId - Expected grant owner.
 * @returns Frozen transcript, including a validated grant.
 */
export function validatePairingTranscript(value: unknown, hostId: string): PairingTranscript {
  const invalid = (): never => { throw new Error('invalid pairing enrollment transcript') }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return invalid()
  const proto = Object.getPrototypeOf(value)
  if ((proto !== Object.prototype && proto !== null) || Reflect.ownKeys(value).length !== keys.length) return invalid()
  const read = (key: typeof keys[number]): unknown => {
    const field = Object.getOwnPropertyDescriptor(value, key)
    if (field === undefined || !field.enumerable || !('value' in field)) return invalid()
    return field.value
  }
  const version = read('version')
  const purpose = read('purpose')
  const hostRole = read('hostRole')
  const hostNonce = read('hostNonce')
  const peerNonce = read('peerNonce')
  const deadline = read('deadline')
  const nonce = (input: unknown): input is string => typeof input === 'string' && input.length === 64 && !/[^0-9a-f]/u.test(input)
  if (version !== 1 || purpose !== 'enrollment' || hostRole !== 'host' || !nonce(hostNonce)
    || !nonce(peerNonce) || hostNonce === peerNonce || typeof deadline !== 'number' || !Number.isSafeInteger(deadline)) return invalid()
  const grant = validatePinGrantV2(read('grant'), hostId)
  if (deadline <= grant.issuedAt || deadline > grant.expiresAt || deadline - grant.issuedAt > 60_000) return invalid()
  return Object.freeze({ version, purpose, hostRole, grant, hostNonce, peerNonce, deadline })
}

/**
 * Check trusted evidence against a previously validated transcript and channel.
 * @param expected - Frozen transcript approved locally.
 * @param channel - Opaque identity supplied by the trusted transport, never decoded from peer data.
 * @param evidence - Fresh trusted evidence of confirmation and nonce freshness, if available.
 * @returns Whether both the channel and the complete transcript match.
 */
export function matchesPairingTranscript(
  expected: PairingTranscript, channel: object, evidence: PairingTranscriptEvidence | undefined,
): boolean {
  try {
    if (evidence?.channel !== channel) return false
    const actual = validatePairingTranscript(evidence.confirmed, expected.grant.hostId)
    return keys.every(key => key === 'grant' || expected[key] === actual[key])
      && JSON.stringify(expected.grant) === JSON.stringify(actual.grant)
  } catch { return false }
}
