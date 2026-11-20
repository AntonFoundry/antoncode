import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { X509Certificate } from 'node:crypto'
import { matchesCertificatePin } from '../src/certificate-pin.ts'

// Synthetic public certificate: fixed test data and a dummy signature, no key generated.
const pem = readFileSync(new URL('fixtures/offline-pin.pem', import.meta.url))
const der = new X509Certificate(pem).raw
const pin = 'bc38c721ba97cd16597b5ad16ae4ca22706b2a9ab1a06fa70b258efabc526de9'
const from = Date.UTC(2025, 0, 1)
const until = Date.UTC(2026, 0, 1)

test('matches the independently supplied full DER digest, regardless of hex case', () => {
  expect(matchesCertificatePin(der, pin, from)).toBe(true)
  expect(matchesCertificatePin(der, pin.toUpperCase(), until - 1)).toBe(true)
})

test('rejects a wrong full pin and ambiguous or malformed spellings', () => {
  for (const value of ['0'.repeat(64), '', pin.slice(0, 63), `${pin}\n`, ` ${pin}`, `${pin}:`, `z${pin.slice(1)}`]) {
    expect(matchesCertificatePin(der, value, from)).toBe(false)
  }
})

test('rejects malformed DER, PEM, concatenation and trailing data', () => {
  for (const value of [Buffer.alloc(0), der.subarray(0, -1), pem, Buffer.concat([der, der]), Buffer.concat([der, Buffer.of(0)])]) {
    expect(matchesCertificatePin(value, pin, from)).toBe(false)
  }
})

test('rejects expired or not-yet-valid certificates and invalid clocks', () => {
  for (const time of [from - 1, until, until + 1, NaN, Infinity, from + 0.5]) {
    expect(matchesCertificatePin(der, pin, time)).toBe(false)
  }
})
