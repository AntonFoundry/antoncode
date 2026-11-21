import { describe, expect, it, vi } from 'vitest'
import {
  createBusyReader, DEFAULT_CHANGE_WAIT_MS, describeBusy, HarnessChangeGate, MAX_CHANGE_WAIT_MS, parseBusyReport, parseGateOptions,
  type BusyRead, type BusyReport,
} from '../src/busy-guard.ts'

const idleRead: BusyRead = { kind: 'not-running' }
const idle: BusyReport = { busy: false, counts: {}, workspaces: [], unattributed: [] }
const busy = (counts: Record<string, number> = { turn: 2, job: 1 }): BusyReport => ({
  busy: true,
  counts,
  workspaces: [{ id: 'w1', title: 'api', path: '/work/api', sessions: [{ sessionId: 's1', activity: [{ kind: 'turn' }] }] }],
  unattributed: [],
})

describe('parseGateOptions', () => {
  const parse = (query: string) => parseGateOptions(new URLSearchParams(query))

  it('waits the default time, does not force, and names no caller unless asked', () => {
    expect(parse('')).toEqual({ force: false, waitMs: DEFAULT_CHANGE_WAIT_MS })
    expect(parse('caller=s1&force=true')).toEqual({ force: true, waitMs: DEFAULT_CHANGE_WAIT_MS, caller: 's1' })
    expect(parse('force=1').force).toBe(true)
    expect(parse('force=yes').force).toBe(false)
    expect(parse('caller=')).not.toHaveProperty('caller')
  })

  it('takes a bounded wait, where zero refuses instead of waiting, and ignores a malformed one', () => {
    expect(parse('waitMs=0').waitMs).toBe(0)
    expect(parse('waitMs=5000').waitMs).toBe(5000)
    expect(parse('waitMs=999999999').waitMs).toBe(MAX_CHANGE_WAIT_MS)
    for (const bad of ['waitMs=-1', 'waitMs=soon', 'waitMs=Infinity']) expect(parse(bad).waitMs).toBe(DEFAULT_CHANGE_WAIT_MS)
  })
})

describe('describeBusy', () => {
  it('names counts and workspaces, with singular and plural forms', () => {
    expect(describeBusy(busy())).toBe('2 turns, 1 job running in "api"')
    expect(describeBusy({ ...busy({ turn: 1 }), unattributed: [{ sessionId: 'x', activity: [{ kind: 'turn' }] }] }))
      .toBe('1 turn running in "api", no workspace')
    expect(describeBusy({ busy: true, counts: { widget: 3 }, workspaces: [], unattributed: [] })).toBe('3 widgets running')
  })
})

describe('parseBusyReport', () => {
  it('accepts the Harness shape and rejects anything else', () => {
    expect(parseBusyReport(busy())).toEqual(busy())
    for (const bad of [null, 'x', {}, { busy: 'yes', counts: {}, workspaces: [], unattributed: [] }, { busy: true, counts: {}, workspaces: {}, unattributed: [] }]) {
      expect(parseBusyReport(bad)).toBeUndefined()
    }
  })
})

/** The reason of an unavailable read; fails the test for any other outcome. */
function unavailableReason(read: BusyRead): string {
  if (read.kind !== 'unavailable') throw new Error(`expected an unavailable read, got ${read.kind}`)
  return read.reason
}

describe('createBusyReader', () => {
  function harness(options: { running?: boolean; token?: string | undefined; routes?: (url: string, headers: Headers) => Response } = {}) {
    const calls: { url: string; cookie: string | null }[] = []
    const fetcher = vi.fn((input: Request | string | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      const headers = new Headers(init?.headers)
      calls.push({ url, cookie: headers.get('cookie') })
      if (options.routes !== undefined) return Promise.resolve(options.routes(url, headers))
      if (url.includes('?token=')) {
        return Promise.resolve(new Response(null, { status: 303, headers: { 'set-cookie': 'dsh-auth-x=abc; Path=/; HttpOnly' } }))
      }
      return Promise.resolve(Response.json(busy()))
    }) as unknown as typeof fetch
    const read = createBusyReader({
      harnessUrl: 'http://127.0.0.1:3080',
      launchToken: () => 'token' in options ? options.token : 'tok',
      running: () => Promise.resolve(options.running ?? true),
      fetch: fetcher,
    })
    return { read, calls }
  }

  it('mints a cookie from the launch token once, then reuses it and names the caller', async () => {
    const { read, calls } = harness()
    expect(await read('me')).toEqual({ kind: 'report', report: busy() })
    await read()
    expect(calls.map(call => call.url)).toEqual([
      'http://127.0.0.1:3080/?token=tok',
      'http://127.0.0.1:3080/api/workspaces/active?caller=me',
      'http://127.0.0.1:3080/api/workspaces/active',
    ])
    expect(calls[1]?.cookie).toBe('dsh-auth-x=abc')
    expect(calls[2]?.cookie).toBe('dsh-auth-x=abc')
  })

  it('reports not-running without asking when no Harness answers', async () => {
    const { read, calls } = harness({ running: false })
    expect(await read()).toEqual({ kind: 'not-running' })
    expect(calls).toEqual([])
  })

  it('is unavailable without a launch token, when the token is refused, and on transport or shape failures', async () => {
    expect(unavailableReason(await harness({ token: undefined }).read())).toContain('launch token')
    expect(unavailableReason(await harness({ routes: () => new Response(null, { status: 401 }) }).read())).toContain('refused')
    expect(unavailableReason(await harness({ routes: url => url.includes('?token=') ? new Response(null, { status: 303, headers: { 'set-cookie': 'a=b' } }) : new Response(null, { status: 500 }) }).read()))
      .toBe('the Harness answered HTTP 500')
    expect(unavailableReason(await harness({ routes: url => url.includes('?token=') ? new Response(null, { status: 303, headers: { 'set-cookie': 'a=b' } }) : Response.json({ nope: true }) }).read()))
      .toContain('unexpected shape')
    const failing = createBusyReader({
      harnessUrl: 'http://h', launchToken: () => 't', running: () => Promise.resolve(true),
      fetch: () => Promise.reject(new Error('socket hang up')),
    })
    expect(await failing()).toEqual({ kind: 'unavailable', reason: 'socket hang up' })
  })

  it('treats a missing route as an old Harness that cannot say', async () => {
    const { read } = harness({ routes: url => url.includes('?token=') ? new Response(null, { status: 303, headers: { 'set-cookie': 'a=b' } }) : new Response(null, { status: 404 }) })
    expect(await read()).toEqual({ kind: 'unsupported' })
  })

  it('mints another cookie once when the cached one stops working', async () => {
    let asked = 0
    const { read, calls } = harness({
      routes: (url) => {
        if (url.includes('?token=')) return new Response(null, { status: 303, headers: { 'set-cookie': `c${calls.length}=v` } })
        asked += 1
        return asked === 1 ? new Response(null, { status: 401 }) : Response.json(idle)
      },
    })
    expect(await read()).toEqual({ kind: 'report', report: idle })
    expect(calls.filter(call => call.url.includes('?token=')).length).toBe(2)
  })
})

describe('HarnessChangeGate', () => {
  const settle = async (): Promise<void> => { for (let i = 0; i < 20; i += 1) await Promise.resolve() }

  /** A scripted reader and a fake clock; the wait loop only advances when the test ticks. */
  function gate(script: BusyRead[], pollMs = 1000) {
    let clock = 0
    const sleepers: (() => void)[] = []
    const reads: (string | undefined)[] = []
    const logs: string[] = []
    const notices: string[][] = []
    const queue = [...script]
    const instance = new HarnessChangeGate({
      read: (caller) => {
        reads.push(caller)
        return Promise.resolve(queue.length > 1 ? queue.shift() ?? idleRead : queue[0] ?? idleRead)
      },
      pollMs,
      log: message => logs.push(message),
      notify: (title, body) => notices.push([title, body]),
      now: () => clock,
      sleep: () => new Promise<void>(resolve => sleepers.push(resolve)),
    })
    /** Let one poll interval pass for every waiting change. */
    const tick = async (times = 1): Promise<void> => {
      for (let i = 0; i < times; i += 1) {
        clock += pollMs
        for (const wake of sleepers.splice(0)) wake()
        await settle()
      }
    }
    return { instance, reads, logs, notices, tick }
  }
  const report = (value: BusyReport): BusyRead => ({ kind: 'report', report: value })
  it('runs at once when nothing runs, when no Harness answers, and when an old Harness cannot report', async () => {
    for (const read of [report(idle), { kind: 'not-running' } as const, { kind: 'unsupported' } as const]) {
      const { instance } = gate([read])
      const run = vi.fn(() => Promise.resolve('done'))
      expect(await instance.request('restart', run, { waitMs: 1000 })).toEqual({ kind: 'ran', value: 'done' })
      expect(run).toHaveBeenCalledOnce()
    }
  })

  it('refuses when it cannot tell, naming force as the way past', async () => {
    const { instance } = gate([{ kind: 'unavailable', reason: 'boom' }])
    const run = vi.fn(() => Promise.resolve(1))
    const result = await instance.request('stop', run, { waitMs: 1000 })
    if (result.kind !== 'refused') throw new Error(`expected a refusal, got ${result.kind}`)
    expect(result.reason).toBe('unavailable')
    expect(result.detail).toContain('force')
    expect(run).not.toHaveBeenCalled()
  })

  it('refuses immediately when running work meets a zero wait budget', async () => {
    const { instance } = gate([report(busy())])
    const run = vi.fn(() => Promise.resolve(1))
    expect(await instance.request('restart', run, { waitMs: 0 })).toMatchObject({
      kind: 'refused', reason: 'busy', detail: '2 turns, 1 job running in "api"', report: busy(),
    })
    expect(run).not.toHaveBeenCalled()
  })

  it('force runs over running work without asking, and drops a waiting change', async () => {
    const { instance, reads, tick } = gate([report(busy())])
    const first = vi.fn(() => Promise.resolve(1))
    expect((await instance.request('restart', first, { waitMs: 60_000 })).kind).toBe('waiting')
    const forced = vi.fn(() => Promise.resolve('forced'))
    expect(await instance.request('restart', forced, { waitMs: 60_000, force: true })).toEqual({ kind: 'ran', value: 'forced' })
    expect(instance.pending()).toBeUndefined()
    expect(reads.length).toBe(1)
    await tick(3)
    expect(first).not.toHaveBeenCalled()
  })

  it('waits behind running work, keeps its view fresh, and runs once the work clears', async () => {
    const { instance, reads, logs, tick } = gate([report(busy()), report(busy({ job: 1 })), report(idle)])
    const run = vi.fn(() => Promise.resolve('restarted'))
    const result = await instance.request('restart', run, { waitMs: 600_000, caller: 'me' })
    expect(result).toMatchObject({ kind: 'waiting', pending: { action: 'restart', since: 0, deadline: 600_000, waitingOn: '2 turns, 1 job running in "api"' } })
    expect(instance.pending()?.action).toBe('restart')
    await tick()
    expect(run).not.toHaveBeenCalled()
    expect(instance.pending()?.waitingOn).toBe('1 job running in "api"')
    await tick()
    expect(run).toHaveBeenCalledOnce()
    expect(instance.pending()).toBeUndefined()
    // Every read names the asker, so its own turn never blocks the change.
    expect(reads).toEqual(['me', 'me', 'me'])
    expect(logs.some(line => line.includes('waiting: 2 turns'))).toBe(true)
    expect(logs.some(line => line.includes('proceeding after 2s'))).toBe(true)
    expect(instance.lastOutcome()).toMatchObject({ action: 'restart', outcome: 'done' })
  })

  it('gives up at the deadline, says so visibly, and never runs', async () => {
    const { instance, notices, logs, tick } = gate([report(busy())], 1000)
    const run = vi.fn(() => Promise.resolve(1))
    await instance.request('restart', run, { waitMs: 3000 })
    await tick(3)
    expect(run).not.toHaveBeenCalled()
    expect(instance.pending()).toBeUndefined()
    expect(notices.map(notice => notice[0])).toEqual(['Anton restart not done'])
    expect(notices[0]?.[1]).toContain('force')
    expect(logs.some(line => line.includes('gave up'))).toBe(true)
    expect(instance.lastOutcome()).toMatchObject({ action: 'restart', outcome: 'gave-up', at: 3000 })
  })

  it('treats an unreadable answer while waiting as transient', async () => {
    const { instance, tick } = gate([report(busy()), { kind: 'unavailable', reason: 'blip' }, report(idle)])
    const run = vi.fn(() => Promise.resolve(1))
    await instance.request('stop', run, { waitMs: 600_000 })
    await tick(2)
    expect(run).toHaveBeenCalledOnce()
  })

  it('cancels a waiting change and reports whether one waited', async () => {
    const { instance, tick } = gate([report(busy())])
    expect(instance.cancel()).toBe(false)
    const run = vi.fn(() => Promise.resolve(1))
    await instance.request('restart', run, { waitMs: 600_000 })
    expect(instance.lastOutcome()).toBeUndefined()
    expect(instance.cancel()).toBe(true)
    expect(instance.lastOutcome()).toMatchObject({ action: 'restart', outcome: 'cancelled' })
    await tick(2)
    expect(run).not.toHaveBeenCalled()
    expect(instance.pending()).toBeUndefined()
  })

  it('lets a newer request replace the waiting one', async () => {
    const { instance, tick } = gate([report(busy()), report(busy()), report(idle)])
    const first = vi.fn(() => Promise.resolve('first'))
    const second = vi.fn(() => Promise.resolve('second'))
    await instance.request('restart', first, { waitMs: 600_000 })
    await instance.request('stop', second, { waitMs: 600_000 })
    expect(instance.pending()?.action).toBe('stop')
    await tick()
    expect(first).not.toHaveBeenCalled()
    expect(second).toHaveBeenCalledOnce()
  })

  it('reports a change that fails after waiting instead of swallowing it', async () => {
    const { instance, notices, tick } = gate([report(busy()), report(idle)])
    await instance.request('restart', () => Promise.reject(new Error('port in use')), { waitMs: 600_000 })
    await tick()
    expect(notices).toEqual([['Anton restart failed', 'port in use']])
    expect(instance.lastOutcome()).toMatchObject({ outcome: 'failed', detail: 'port in use' })
  })
})
