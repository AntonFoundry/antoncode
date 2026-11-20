import { createNodeTlsCloseAck, type NodeTlsCloseSource } from './node-tls-close-ack.ts'

/** Owns connections for one exact ledger run. A registration is not authorization. */
export function createOfflineConnectionRegistry(run: object, timeoutMs: number) {
  const closeSocket = createNodeTlsCloseAck(timeoutMs)
  const sockets = new WeakSet<NodeTlsCloseSource>()
  const grants = new Map<string, Array<{ socket: NodeTlsCloseSource; stopWork: () => Promise<true> }>>()
  const revocations = new Map<string, Promise<true>>()

  return {
    /** Track an already admitted socket, returning a check bound to that exact registration. */
    track(owner: object, grant: string, socket: NodeTlsCloseSource, stopWork: () => Promise<true>) {
      if (owner !== run || revocations.has(grant) || sockets.has(socket)) {
        throw new Error('connection registration denied')
      }
      sockets.add(socket)
      const entries = grants.get(grant) ?? []
      entries.push({ socket, stopWork })
      grants.set(grant, entries)
      return (currentRun: object, currentGrant: string, currentSocket: NodeTlsCloseSource): boolean =>
        currentRun === run && currentGrant === grant && currentSocket === socket && !revocations.has(grant)
    },

    /** Gate the grant before cleanup; acknowledge only once every socket and work stop is confirmed. */
    revoke(owner: object, grant: string): Promise<true> {
      if (owner !== run) return Promise.reject(new Error('connection revocation denied'))
      const previous = revocations.get(grant)
      if (previous !== undefined) return previous
      const outcome = Promise.withResolvers<true>()
      revocations.set(grant, outcome.promise)
      const entries = grants.get(grant) ?? []
      grants.delete(grant)
      const pending = entries.flatMap(({ socket, stopWork }) => [
        closeSocket(socket),
        Promise.resolve().then(() => stopWork()),
      ])
      void Promise.allSettled(pending).then((results) => {
        if (results.every(result => result.status === 'fulfilled' && result.value === true)) {
          outcome.resolve(true)
        } else {
          outcome.reject(new Error('connection teardown was not acknowledged'))
        }
      })
      return outcome.promise
    },
  }
}
