/** The Console device-flow login: pacing, settlement, and credential persistence. */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { OpencodeConsoleLoginFlow } from '../src/console-login.ts'

const directories: string[] = []
const env: Array<[string, string | undefined]> = []

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
  while (env.length > 0) {
    const [name, value] = env.pop() ?? ['', undefined]
    if (value === undefined) Reflect.deleteProperty(process.env, name)
    else process.env[name] = value
  }
  vi.restoreAllMocks()
})

/** Isolated Console data/cache directories plus a stopped clock. */
function isolate(): { data: string; cache: string; now: number } {
  const root = mkdtempSync(join(tmpdir(), 'console-login-'))
  directories.push(root)
  const data = join(root, 'data', 'opencode-console')
  const cache = join(root, 'cache', 'opencode-console')
  for (const [name, value] of [['XDG_DATA_HOME', join(root, 'data')], ['XDG_CACHE_HOME', join(root, 'cache')]] as const) {
    env.push([name, process.env[name]])
    process.env[name] = value
  }
  return { data, cache, now: 1_000_000 }
}

/** One JSON-responding fetch double keyed by URL. */
function fetchJson(routes: Readonly<Record<string, unknown>>): typeof fetch {
  return vi.fn(async (input: unknown) => {
    const url = String(input instanceof Request ? input.url : input)
    const body = routes[url]
    if (body === undefined) throw new Error(`unexpected fetch ${url}`)
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
  }) as unknown as typeof fetch
}

const DEVICE_CODE = {
  device_code: 'dev-1',
  user_code: 'ABCD-EFGH',
  verification_uri: 'https://console.test/verify',
  verification_uri_complete: 'https://console.test/verify?code=ABCD-EFGH',
  expires_in: 600,
  interval: 5,
}
const TOKEN = { access_token: 'at', refresh_token: 'rt', expires_in: 3600, org_id: 'wrk_1' }

function consoleRoutes(): Record<string, unknown> {
  return {
    'https://console.test/auth/device/code': DEVICE_CODE,
    'https://console.test/auth/device/token': TOKEN,
    'https://console.test/api/user': { id: 'acc_1', email: 'a@b.c' },
    'https://console.test/api/orgs': [{ id: 'wrk_1', name: 'Workspace' }],
  }
}

describe('OpencodeConsoleLoginFlow', () => {
  it('starts, polls pending, and settles done with the credential stored', async () => {
    const { data, cache } = isolate()
    let clock = 1_000_000
    const routes = consoleRoutes()
    const flow = new OpencodeConsoleLoginFlow({
      fetchImpl: fetchJson(routes),
      now: () => clock,
      server: 'https://console.test',
    })
    const started = await flow.start()
    expect(started).toMatchObject({ status: 'pending', userCode: 'ABCD-EFGH', verificationUri: DEVICE_CODE.verification_uri_complete })

    // Before the code's own interval the status view is served without polling.
    expect((await flow.status(started.loginId))?.status).toBe('pending')

    clock += 6000
    const done = await flow.status(started.loginId)
    expect(done).toMatchObject({ status: 'done' })
    const credential = JSON.parse(readFileSync(join(data, 'credential.json'), 'utf8'))
    expect(credential).toMatchObject({
      type: 'oauth', server: 'https://console.test', access: 'at', refresh: 'rt',
      accountID: 'acc_1', email: 'a@b.c', orgID: 'wrk_1', orgName: 'Workspace',
    })
    expect(credential.expires).toBe(1_000_000 + 6000 + 3600 * 1000)
    expect(existsSync(join(cache, 'config.json'))).toBe(false)
  })

  it('paces polls on authorization_pending and slow_down, and expires unapproved codes', async () => {
    isolate()
    let clock = 1_000_000
    let tokenState: unknown = { error: 'authorization_pending' }
    const fetchImpl = vi.fn(async (input: unknown) => {
      const url = String(input)
      if (url === 'https://console.test/auth/device/token') return new Response(JSON.stringify(tokenState), { status: 200 })
      if (url === 'https://console.test/auth/device/code') return new Response(JSON.stringify(DEVICE_CODE), { status: 200 })
      throw new Error(`unexpected fetch ${url}`)
    }) as unknown as typeof fetch
    const flow = new OpencodeConsoleLoginFlow({ fetchImpl, now: () => clock, server: 'https://console.test' })
    const started = await flow.start()

    // The first two statuses ride inside the code's interval: no token polls.
    expect((await flow.status(started.loginId))?.status).toBe('pending')
    expect((await flow.status(started.loginId))?.status).toBe('pending')
    expect(fetchImpl).toHaveBeenCalledTimes(1)

    clock += 6000
    expect((await flow.status(started.loginId))?.status).toBe('pending')
    expect(fetchImpl).toHaveBeenCalledTimes(2)

    // slow_down pushes the interval out; the next status inside it skips.
    tokenState = { error: 'slow_down' }
    clock += 6000
    expect((await flow.status(started.loginId))?.status).toBe('pending')
    expect(fetchImpl).toHaveBeenCalledTimes(3)
    clock += 6000
    expect((await flow.status(started.loginId))?.status).toBe('pending')
    expect(fetchImpl).toHaveBeenCalledTimes(3)

    tokenState = { error: 'expired_token' }
    clock += 11_000
    expect((await flow.status(started.loginId))?.status).toBe('expired')
    expect(fetchImpl).toHaveBeenCalledTimes(4)
  })

  it('settles denied and cancelled, and drops unknown ids', async () => {
    isolate()
    const tokenState: unknown = { error: 'access_denied' }
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify(tokenState), { status: 200 })) as unknown as typeof fetch
    let clock = 1_000_000
    const flow = new OpencodeConsoleLoginFlow({ fetchImpl, now: () => clock, server: 'https://console.test' })
    const started = await flow.start()
    clock += 6000
    expect(await flow.status(started.loginId)).toMatchObject({ status: 'denied' })
    expect(await flow.status(started.loginId)).toMatchObject({ status: 'denied' })
    expect(await flow.status('gone')).toBeUndefined()
    expect(await flow.cancel('gone')).toBeUndefined()
  })

  it('cancels a pending login', async () => {
    isolate()
    const flow = new OpencodeConsoleLoginFlow({ fetchImpl: fetchJson(consoleRoutes()), server: 'https://console.test' })
    const started = await flow.start()
    expect(await flow.cancel(started.loginId)).toMatchObject({ status: 'cancelled' })
    expect(await flow.status(started.loginId)).toMatchObject({ status: 'cancelled' })
  })
})
