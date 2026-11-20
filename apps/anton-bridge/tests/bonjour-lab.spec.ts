import { expect, test } from 'bun:test'
import { LAB_PORT, labResponse, parseLabConfig, startLabBrowser } from './bonjour-lab/fixture.ts'
import { lanCookie } from '../src/lan-access.ts'

const token = 'a'.repeat(64)
const access = parseLabConfig(`anton-bonjour-lab-v2 on off off ${token}`).access

test('lab uses a dedicated port and requires private configuration', () => {
  expect(LAB_PORT).toBe(43742)
  for (const input of ['', 'on on', 'anton-bonjour-lab-v2 on on short']) {
    expect(() => parseLabConfig(input)).toThrow('Invalid Bonjour lab configuration')
  }
  expect(parseLabConfig(`anton-bonjour-lab-v2 off on off ${token}`).access.enabled).toBe(false)
})

test('fixture is read-only and fails closed without socket peer data', () => {
  const request = new Request('http://localhost/bridge/api/status', { headers: { cookie: lanCookie(token) } })
  expect(labResponse(request, access).status).toBe(401)
  expect(labResponse(request, access, '127.0.0.1').status).toBe(200)
  expect(labResponse(request, access, '192.0.2.10').status).toBe(404)
  expect(labResponse(new Request('http://localhost/bridge/api/restart', { method: 'POST' }), access, '127.0.0.1').status).toBe(405)
})


test('browse opt-in is independent and hints remain on the local desktop surface', async () => {
  const config = parseLabConfig(`anton-bonjour-lab-v2 off off on ${token}`)
  expect(config).toMatchObject({ browse: true, bonjour: false, access: { enabled: false } })
  expect(startLabBrowser(false, () => { throw new Error('must not launch') })).toBeUndefined()
  let launched = 0
  const browser = startLabBrowser(config.browse, () => {
    launched++
    return { stdout: new ReadableStream<Uint8Array>(), exited: new Promise<number>(() => {}), close() {} }
  })
  expect(launched).toBe(1)
  const request = new Request('http://localhost/bridge/api/bonjour-hints', { headers: { cookie: lanCookie(token) } })
  expect(labResponse(request, access, '192.0.2.10', browser).status).toBe(404)
  expect(await labResponse(request, access, '127.0.0.1', browser).json()).toEqual([])
  await browser?.stop()
})
