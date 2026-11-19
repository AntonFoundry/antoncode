import { expect, test } from 'bun:test'
import { LAB_PORT, labResponse, parseLabConfig } from './bonjour-lab/fixture.ts'
import { lanCookie } from '../src/lan-access.ts'

const token = 'a'.repeat(64)
const access = parseLabConfig(`anton-bonjour-lab-v1 on off ${token}`).access

test('lab uses a dedicated port and requires private configuration', () => {
  expect(LAB_PORT).toBe(43742)
  for (const input of ['', 'on on', 'anton-bonjour-lab-v1 on on short']) {
    expect(() => parseLabConfig(input)).toThrow('Invalid Bonjour lab configuration')
  }
  expect(parseLabConfig(`anton-bonjour-lab-v1 off on ${token}`).access.enabled).toBe(false)
})

test('fixture is read-only and fails closed without socket peer data', () => {
  const request = new Request('http://localhost/bridge/api/status', { headers: { cookie: lanCookie(token) } })
  expect(labResponse(request, access).status).toBe(401)
  expect(labResponse(request, access, '127.0.0.1').status).toBe(200)
  expect(labResponse(request, access, '192.0.2.10').status).toBe(404)
  expect(labResponse(new Request('http://localhost/bridge/api/restart', { method: 'POST' }), access, '127.0.0.1').status).toBe(405)
})
