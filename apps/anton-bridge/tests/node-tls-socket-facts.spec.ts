import { expect, test } from 'bun:test'
import { X509Certificate } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { readNodeTlsSocketFacts, type NodeTlsSocketFactsSource } from '../src/node-tls-socket-facts.ts'

const local = new X509Certificate(readFileSync(new URL('fixtures/offline-pin.pem', import.meta.url)))
// A second synthetic public fixture changes only the serial. Neither dummy signature authenticates a peer.
const peerDer = Buffer.from(local.raw)
peerDer[13] = 2
const peer = new X509Certificate(peerDer)
const pins = {
  local: 'bc38c721ba97cd16597b5ad16ae4ca22706b2a9ab1a06fa70b258efabc526de9',
  peer: '85856bb5621598cdaae617a834bbf926ee4aa25419cd4225b93e4de430af4487',
}
const now = Date.UTC(2025, 0, 1)
const end = Date.UTC(2026, 0, 1)

function socket(overrides: Partial<NodeTlsSocketFactsSource> = {}): NodeTlsSocketFactsSource {
  return {
    authorized: true, authorizationError: null, destroyed: false, readyState: 'open', readable: true, writable: true,
    getProtocol: () => 'TLSv1.3', getX509Certificate: () => local, getPeerX509Certificate: () => peer,
    ...overrides,
  }
}

test('returns detached immutable matching local and peer leaf facts', () => {
  const facts = readNodeTlsSocketFacts(socket(), pins, now)
  expect(facts).toEqual({
    local: { sha256: pins.local, notBefore: now, notAfter: end },
    peer: { sha256: pins.peer, notBefore: now, notAfter: end },
  })
  expect(Object.isFrozen(facts?.local)).toBe(true)
  expect(Object.isFrozen(facts?.peer)).toBe(true)
  expect(Object.isFrozen(facts)).toBe(true)
})

test('denies unauthorized, non-TLS-1.3, closed and half-closed sockets', () => {
  const cases: Partial<NodeTlsSocketFactsSource>[] = [
    { authorized: false }, { authorizationError: new Error('private detail') },
    { getProtocol: () => 'TLSv1.2' }, { getProtocol: () => null },
    { destroyed: true }, { readyState: 'opening' }, { readable: false }, { writable: false },
  ]
  for (const overrides of cases) expect(readNodeTlsSocketFacts(socket(overrides), pins, now)).toBeUndefined()
})

test('denies missing or mismatched leaf material and noncanonical pins', () => {
  expect(readNodeTlsSocketFacts(socket({ getX509Certificate: () => undefined }), pins, now)).toBeUndefined()
  expect(readNodeTlsSocketFacts(socket({ getPeerX509Certificate: () => undefined }), pins, now)).toBeUndefined()
  expect(readNodeTlsSocketFacts(socket({ getPeerX509Certificate: () => local }), pins, now)).toBeUndefined()
  expect(readNodeTlsSocketFacts(socket(), { local: pins.peer, peer: pins.local }, now)).toBeUndefined()
  for (const pin of ['', pins.local, pins.peer.toUpperCase(), `${pins.peer}\n`, '0'.repeat(64)]) {
    expect(readNodeTlsSocketFacts(socket(), { local: pins.local, peer: pin }, now)).toBeUndefined()
  }
})

test('denies invalid clocks, expired leaves, and socket errors or closure during extraction', () => {
  for (const time of [now - 1, end, NaN]) expect(readNodeTlsSocketFacts(socket(), pins, time)).toBeUndefined()
  const failed = socket({ getPeerX509Certificate() { throw new Error('private detail') } })
  expect(readNodeTlsSocketFacts(failed, pins, now)).toBeUndefined()
  const closing = socket({ getPeerX509Certificate() { closing.destroyed = true; return peer } })
  expect(readNodeTlsSocketFacts(closing, pins, now)).toBeUndefined()
})
