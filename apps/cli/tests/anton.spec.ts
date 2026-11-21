import { describe, expect, it } from 'vitest'
import { runAnton } from '../src/anton.ts'

interface Call { readonly url: string; readonly method: string }

/** A scripted bridge: each call takes the next response whose matcher accepts its URL. */
function bridge(script: { match: (url: string) => boolean; respond: () => Response | Promise<Response> }[]) {
  const calls: Call[] = []
  const lines: { out: string[]; err: string[] } = { out: [], err: [] }
  const fetcher = ((input: Request | string | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    calls.push({ url, method: init?.method ?? 'GET' })
    const entry = script.find(candidate => candidate.match(url))
    return entry === undefined ? Promise.reject(new Error(`unexpected request ${url}`)) : Promise.resolve(entry.respond())
  })
  const deps = {
    fetch: fetcher,
    sleep: () => Promise.resolve(),
    out: (line: string) => lines.out.push(line),
    err: (line: string) => lines.err.push(line),
    onInterrupt: () => () => {},
    pollMs: 1,
  }
  return { calls, lines, deps }
}

const restartUrl = (url: string): boolean => url.includes('/bridge/api/harness/restart')
const statusUrl = (url: string): boolean => url.endsWith('/bridge/api/status')
const pending = (waitingOn: string) => ({ action: 'restart', deadline: Date.now() + 60_000, waitingOn })

describe('anton stop / restart over running work', () => {
  it('passes --force and --wait to the bridge as query parameters', async () => {
    const { calls, deps } = bridge([{ match: restartUrl, respond: () => Response.json({ restarted: true }) }])
    expect(await runAnton('restart', { force: true, waitSeconds: 90 }, deps)).toBe(0)
    expect(calls).toEqual([{ url: 'http://127.0.0.1:3742/bridge/api/harness/restart?force=true&waitMs=90000', method: 'POST' }])
  })

  it('sends no query when nothing was asked, and never to start or status', async () => {
    const stop = bridge([{ match: url => url.includes('/harness/stop'), respond: () => Response.json({ stopped: true }) }])
    await runAnton('stop', {}, stop.deps)
    expect(stop.calls[0]?.url).toBe('http://127.0.0.1:3742/bridge/api/harness/stop')
    const start = bridge([{ match: url => url.includes('/harness/start'), respond: () => Response.json({}) }])
    await runAnton('start', { force: true, waitSeconds: 5 }, start.deps)
    expect(start.calls[0]?.url).toBe('http://127.0.0.1:3742/bridge/api/harness/start')
  })

  it('explains a refusal with what runs and both ways to proceed', async () => {
    const { lines, deps } = bridge([{
      match: restartUrl,
      respond: () => Response.json({ error: 'harness_busy', detail: '2 turns running in "api"' }, { status: 409 }),
    }])
    expect(await runAnton('restart', { waitSeconds: 0 }, deps)).toBe(1)
    expect(lines.err.join('\n')).toContain('2 turns running in "api"')
    expect(lines.err.join('\n')).toContain('anton restart --wait <seconds>')
    expect(lines.err.join('\n')).toContain('anton restart --force')
  })

  it('waits behind running work, prints what it waits on once per change, and reports success', async () => {
    let polls = 0
    const { lines, deps, calls } = bridge([
      { match: restartUrl, respond: () => Response.json({ status: 'waiting', pending_change: pending('2 turns running') }, { status: 202 }) },
      {
        match: statusUrl,
        respond: () => {
          polls += 1
          if (polls === 1) return Response.json({ pending_change: pending('2 turns running') })
          if (polls === 2) return Response.json({ pending_change: pending('1 job running') })
          return Response.json({ pending_change: null, last_change: { action: 'restart', outcome: 'done' } })
        },
      },
    ])
    expect(await runAnton('restart', {}, deps)).toBe(0)
    expect(lines.out.map(line => line.replace(/gives up in \d+s/, 'gives up in Ns'))).toEqual([
      'anton: restart waiting: 2 turns running (gives up in Ns; Ctrl-C cancels, --force proceeds now)',
      'anton: restart waiting: 1 job running (gives up in Ns; Ctrl-C cancels, --force proceeds now)',
      'anton: restart done',
    ])
    expect(calls.filter(call => statusUrl(call.url)).length).toBe(3)
  })

  it('exits non-zero when the bridge gave up, failed, or the change was cancelled', async () => {
    const outcomes = [
      [{ action: 'restart', outcome: 'gave-up', detail: 'still 1 job running' }, 'still 1 job running'],
      [{ action: 'restart', outcome: 'failed', detail: 'port in use' }, 'port in use'],
      [null, 'cancelled'],
    ] as const
    for (const [last, text] of outcomes) {
      const { lines, deps } = bridge([
        { match: restartUrl, respond: () => Response.json({ pending_change: pending('1 job running') }, { status: 202 }) },
        { match: statusUrl, respond: () => Response.json({ pending_change: null, last_change: last }) },
      ])
      expect(await runAnton('restart', {}, deps)).toBe(1)
      expect(lines.err.join('\n')).toContain(text)
    }
  })

  it('cancels the queued change on Ctrl-C and exits 130', async () => {
    let interrupt: () => void = () => {}
    const { lines, deps, calls } = bridge([
      { match: restartUrl, respond: () => Response.json({ pending_change: pending('1 job running') }, { status: 202 }) },
      { match: url => url.includes('/harness/pending/cancel'), respond: () => Response.json({ cancelled: true }) },
      { match: statusUrl, respond: () => Response.json({ pending_change: pending('1 job running') }) },
    ])
    const exit = await runAnton('restart', {}, {
      ...deps,
      onInterrupt: (handler) => { interrupt = handler; return () => {} },
      sleep: () => { interrupt(); return Promise.resolve() },
    })
    expect(exit).toBe(130)
    expect(calls.some(call => call.url.includes('/harness/pending/cancel') && call.method === 'POST')).toBe(true)
    expect(lines.err.join('\n')).toContain('restart cancelled')
  })

  it('gives up reading status after the bridge stops answering', async () => {
    const { lines, deps } = bridge([
      { match: restartUrl, respond: () => Response.json({ pending_change: pending('1 job running') }, { status: 202 }) },
      { match: statusUrl, respond: () => { throw new Error('ECONNREFUSED') } },
    ])
    expect(await runAnton('restart', {}, deps)).toBe(1)
    expect(lines.err.join('\n')).toContain('bridge stopped answering')
  })

  it('reports an unreachable bridge and other HTTP failures', async () => {
    const down = bridge([])
    expect(await runAnton('restart', {}, down.deps)).toBe(1)
    expect(down.lines.err.join('\n')).toContain('bridge not reachable')
    const broken = bridge([{ match: restartUrl, respond: () => new Response('nope', { status: 503 }) }])
    expect(await runAnton('restart', {}, broken.deps)).toBe(1)
    expect(broken.lines.err.join('\n')).toContain('HTTP 503')
  })

  it('prints the status body for a read', async () => {
    const { lines, deps } = bridge([{ match: statusUrl, respond: () => new Response('{"ok":true}') }])
    expect(await runAnton('status', {}, deps)).toBe(0)
    expect(lines.out).toEqual(['{"ok":true}'])
  })
})
