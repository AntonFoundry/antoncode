import { isIP } from 'node:net'

/** Detached, unauthenticated endpoint observation. Never use it as a device identity or grant. */
export interface BonjourCandidate {
  readonly id: string
  readonly host: string
  readonly port: number
  readonly expiresAt: number
}

/** Passive feed for resolved `_anton._tcp.local.` records. IDs are scoped to the feed. */
export interface BonjourCandidateFeed {
  subscribe(update: (record: unknown) => void): () => void
}

function endpointHost(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 254 || value.length === 0 || /[^a-z0-9.:-]/i.test(value)) return undefined
  const host = value.toLowerCase()
  if (isIP(host)) return host
  const name = host.endsWith('.') ? host.slice(0, -1) : host
  if (name.length > 253 || !name.endsWith('.local')) return undefined
  return name.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) ? name : undefined
}

/**
 * Track untrusted hints from an injected passive feed; does not resolve or connect to them.
 * @param options - explicit opt-in, feed, and nondecreasing process-local clock in milliseconds.
 * @returns a detached snapshot and an idempotent stop that clears observations and unsubscribes.
 */
export function startBonjourCandidates(options: {
  enabled?: boolean
  feed: BonjourCandidateFeed
  now: () => number
}): { snapshot(): readonly BonjourCandidate[]; stop(): void } {
  const candidates = new Map<string, BonjourCandidate>()
  let active = options.enabled === true
  let lastTime = 0
  const prune = (): number | undefined => {
    const now = options.now()
    if (!Number.isFinite(now) || now < lastTime || now > Number.MAX_SAFE_INTEGER - 120_000) {
      candidates.clear()
      return undefined
    }
    lastTime = now
    for (const [id, candidate] of candidates) if (candidate.expiresAt <= now) candidates.delete(id)
    return now
  }
  const update = (record: unknown): void => {
    if (!active || typeof record !== 'object' || record === null || Array.isArray(record)) return
    if (!('id' in record) || typeof record.id !== 'string' || record.id.length === 0
      || record.id.length > 128 || /[^a-z0-9_.:-]/i.test(record.id)) return
    const id = record.id
    if (!('kind' in record)) return
    if (record.kind === 'remove') {
      candidates.delete(id)
      return
    }
    if (record.kind !== 'upsert' || !('host' in record) || !('port' in record) || !('ttlMs' in record)) return
    const host = endpointHost(record.host)
    const { port, ttlMs } = record
    if (host === undefined || typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535
      || typeof ttlMs !== 'number' || !Number.isSafeInteger(ttlMs) || ttlMs <= 0) return
    const now = prune()
    if (now === undefined) return
    candidates.delete(id)
    if (candidates.size >= 64) {
      const oldest = candidates.keys().next()
      if (!oldest.done) candidates.delete(oldest.value)
    }
    candidates.set(id, { id, host, port, expiresAt: now + Math.min(ttlMs, 120_000) })
  }
  let unsubscribe: (() => void) | undefined
  if (active) {
    try { unsubscribe = options.feed.subscribe(update) } catch (error) {
      active = false
      candidates.clear()
      throw error
    }
  }
  return {
    snapshot() {
      if (!active || prune() === undefined) return []
      return Array.from(candidates.values(), candidate => ({ ...candidate }))
    },
    stop() {
      if (!active) return
      active = false
      candidates.clear()
      unsubscribe?.()
    },
  }
}
