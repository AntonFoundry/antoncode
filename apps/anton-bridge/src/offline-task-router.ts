/** A simulated peer transport. `run` must settle after `signal` aborts. */
export interface OfflineTaskTransport {
  run(taskId: string, task: unknown, signal: AbortSignal): Promise<unknown>
}

/** Terminal outcome of one routed task. A task id is accepted at most once. */
export type OfflineTaskOutcome =
  | { readonly status: 'completed'; readonly result: unknown }
  | { readonly status: 'denied' | 'revoked' | 'disconnected' | 'failed' }

interface Peer {
  readonly allows: () => boolean
  readonly transport: OfflineTaskTransport
  gated: 'revoked' | 'disconnected' | undefined
  readonly inFlight: Map<string, { controller: AbortController; settled: Promise<unknown> }>
}

/**
 * Route tasks only to peers whose current pairing handoff still allows them. Unwired and
 * offline: `allows` must combine the exact registry registration check and coordinator handoff.
 * Tasks are never retried or re-dispatched, so a task id executes on at most one peer once.
 */
export function createOfflineTaskRouter() {
  const peers = new Map<string, Peer>()
  const seen = new Set<string>()

  const gate = (peer: Peer, reason: 'revoked' | 'disconnected'): Promise<true> => {
    peer.gated ??= reason
    const settled = [...peer.inFlight.values()].map(({ controller, settled }) => {
      controller.abort()
      return settled
    })
    return Promise.allSettled(settled).then(() => true as const)
  }

  return {
    /** Attach a connected peer. The router never authorizes; `allows` is checked on every step. */
    attach(peerId: string, allows: () => boolean, transport: OfflineTaskTransport): void {
      if (peers.has(peerId)) throw new Error('peer already attached')
      peers.set(peerId, { allows, transport, gated: undefined, inFlight: new Map() })
    },

    /** Dispatch one task; resolves with its terminal outcome and never throws for peer failures. */
    async dispatch(taskId: string, peerId: string, task: unknown): Promise<OfflineTaskOutcome> {
      if (seen.has(taskId)) throw new Error('duplicate task id')
      seen.add(taskId)
      const peer = peers.get(peerId)
      if (peer === undefined || peer.gated !== undefined || !peer.allows()) return { status: 'denied' }
      const controller = new AbortController()
      let running: Promise<unknown>
      try {
        running = Promise.resolve(peer.transport.run(taskId, task, controller.signal))
      } catch {
        // A synchronous transport failure is a failed task; nothing was admitted.
        return { status: 'failed' }
      }
      const settled = running.then(() => undefined, () => undefined)
      peer.inFlight.set(taskId, { controller, settled })
      try {
        const result = await running
        if (peer.gated !== undefined) return { status: peer.gated }
        if (controller.signal.aborted || !peer.allows()) return { status: 'revoked' }
        return { status: 'completed', result }
      } catch {
        // Transport errors map to the gating reason when one applies; otherwise the task failed.
        return { status: peer.gated ?? 'failed' }
      } finally {
        peer.inFlight.delete(taskId)
      }
    },

    /** Work-stop callback for the connection registry: gate, abort, and await every task. */
    stopPeerWork(peerId: string): Promise<true> {
      const peer = peers.get(peerId)
      return peer === undefined ? Promise.resolve(true) : gate(peer, 'revoked')
    },

    /** Record a lost connection: gate the peer and abort its in-flight tasks. */
    disconnect(peerId: string): Promise<true> {
      const peer = peers.get(peerId)
      return peer === undefined ? Promise.resolve(true) : gate(peer, 'disconnected')
    },
  }
}
