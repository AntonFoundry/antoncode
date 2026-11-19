import { createInterface } from 'node:readline'
import { dirname, join } from 'node:path'
import { lanDecision, lanChallengeResponse, isDesktopPath } from '../../src/lan-access.ts'
import { startBonjour, stopBonjourProcess } from '../../src/bonjour.ts'

export const LAB_PORT = 43742

/** Parse private launcher input; nothing is inherited from production config. */
export function parseLabConfig(line: string) {
  const [version, lan, bonjour, token, extra] = line.split(' ')
  if (version !== 'anton-bonjour-lab-v1' || !['off', 'on'].includes(lan ?? '')
    || !['off', 'on'].includes(bonjour ?? '') || !/^[a-f0-9]{64}$/.test(token ?? '') || extra !== undefined) {
    throw new Error('Invalid Bonjour lab configuration')
  }
  return { access: { enabled: lan === 'on', token: token! }, bonjour: bonjour === 'on' }
}

/** Expose only synthetic read-only fixture pages, using the shared LAN gate. */
export function labResponse(request: Request, access: ReturnType<typeof parseLabConfig>['access'], peer?: string): Response {
  const decision = lanDecision(request, access, peer)
  const path = new URL(request.url).pathname
  if (decision.kind === 'denied') return new Response(null, { status: access.enabled ? 401 : 404 })
  if (decision.kind === 'challenge') return lanChallengeResponse(request, access)
  if (isDesktopPath(path) && decision.kind !== 'local') return new Response(null, { status: 404 })
  if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(null, { status: 405 })
  if (path === '/') return new Response('Anton Bonjour lab fixture')
  if (path === '/bridge' || path === '/bridge/api/status') return new Response('Local-only lab fixture')
  return new Response(null, { status: 404 })
}

if (import.meta.main) {
  const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]()
  const first = await lines.next()
  const config = parseLabConfig(first.done ? '' : first.value)
  const server = Bun.serve({
    hostname: config.access.enabled ? '0.0.0.0' : '127.0.0.1',
    port: LAB_PORT,
    fetch: (request, owner) => labResponse(request, config.access, owner.requestIP(request)?.address),
  })
  const stop = startBonjour({
    enabled: config.bonjour,
    lanEnabled: config.access.enabled,
    port: server.port,
    launch(port) {
      const child = Bun.spawn([join(dirname(process.execPath), 'anton-bonjour-publisher'), String(port)], {
        env: {}, stdin: 'pipe', stdout: 'ignore', stderr: 'inherit',
      })
      return { close: () => stopBonjourProcess(child) }
    },
    warn: () => console.error('Bonjour lab advertisement unavailable'),
  })
  let closing = false
  async function shutdown() {
    if (closing) return
    closing = true
    server.stop(true)
    await stop()
    process.exit(0)
  }
  process.on('SIGINT', () => void shutdown())
  process.on('SIGTERM', () => void shutdown())
  await lines.next()
  await shutdown()
}
