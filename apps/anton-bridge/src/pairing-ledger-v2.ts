/** Offline persisted grant schema; validated data is not authorization. */
export interface PinGrantV2 {
  readonly version: 2
  readonly id: string
  readonly hostId: string
  readonly peerId: string
  readonly hostLeafSha256: string
  readonly peerLeafSha256: string
  readonly role: 'device'
  readonly scope: 'pairing'
  readonly issuedAt: number
  readonly expiresAt: number
}

export interface PinLedgerV2 {
  readonly version: 2
  readonly hostId: string
  readonly generation: number
  readonly marker: 'clean' | 'armed'
  readonly grants: readonly PinGrantV2[]
}

const MAX_GRANTS = 64
const MAX_VALIDITY_MS = 24 * 60 * 60 * 1000
const GRANT_FIELDS = [
  'version', 'id', 'hostId', 'peerId', 'hostLeafSha256', 'peerLeafSha256', 'role', 'scope', 'issuedAt', 'expiresAt',
]
const LEDGER_FIELDS = ['version', 'hostId', 'generation', 'marker', 'grants']

function invalid(): never { throw new Error('invalid V2 pairing ledger data') }

function fields(value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return invalid()
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== null && prototype !== Object.prototype) return invalid()
  if (Reflect.ownKeys(value).length !== keys.length) return invalid()
  const result: Record<string, unknown> = {}
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    if (descriptor === undefined || !descriptor.enumerable || !('value' in descriptor)) return invalid()
    result[key] = descriptor.value
  }
  return result
}

function identifier(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 && !/[^A-Za-z0-9_-]/u.test(value)
}

function pin(value: unknown): value is string {
  return typeof value === 'string' && value.length === 64 && !/[^0-9a-f]/u.test(value)
}

function counter(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0)
}

/**
 * Validate grant data for insertion or reopening without modifying the source.
 * @param value - decoded grant record.
 * @param hostId - expected ledger owner.
 * @returns detached immutable grant. Time and authenticated identity must be checked separately at handoff.
 */
export function validatePinGrantV2(value: unknown, hostId: string): PinGrantV2 {
  const { version, id, hostId: owner, peerId, hostLeafSha256, peerLeafSha256, role, scope, issuedAt, expiresAt } =
    fields(value, GRANT_FIELDS)
  if (!identifier(hostId) || owner !== hostId || version !== 2 || !identifier(id) || !identifier(peerId)
    || peerId === hostId || !pin(hostLeafSha256) || !pin(peerLeafSha256) || peerLeafSha256 === hostLeafSha256
    || role !== 'device' || scope !== 'pairing' || !counter(issuedAt) || !counter(expiresAt)
    || expiresAt <= issuedAt || expiresAt - issuedAt > MAX_VALIDITY_MS) return invalid()
  return Object.freeze({ version, id, hostId, peerId, hostLeafSha256, peerLeafSha256, role, scope, issuedAt, expiresAt })
}

/**
 * Validate an entire decoded V2 ledger; refuse old or mixed records without migration.
 * @param value - decoded ledger record.
 * @param hostId - expected ledger owner.
 * @returns detached immutable ledger; an armed marker is preserved, not recovered.
 */
export function validatePinLedgerV2(value: unknown, hostId: string): PinLedgerV2 {
  const { version, hostId: owner, generation, marker, grants } = fields(value, LEDGER_FIELDS)
  if (!identifier(hostId) || owner !== hostId || version !== 2 || !counter(generation)
    || (marker !== 'clean' && marker !== 'armed') || !Array.isArray(grants) || grants.length > MAX_GRANTS
    || Reflect.ownKeys(grants).length !== grants.length + 1) return invalid()
  const checked: PinGrantV2[] = []
  const ids = new Set<string>()
  for (let index = 0; index < grants.length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(grants, String(index))
    if (descriptor === undefined || !descriptor.enumerable || !('value' in descriptor)) return invalid()
    const grant = validatePinGrantV2(descriptor.value, hostId)
    if (ids.has(grant.id)) return invalid()
    ids.add(grant.id)
    checked.push(grant)
  }
  return Object.freeze({ version, hostId, generation, marker, grants: Object.freeze(checked) })
}
