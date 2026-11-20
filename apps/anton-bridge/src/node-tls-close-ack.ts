/** The listener-owned connection's close event and termination operation. */
export type NodeTlsCloseSource = {
  once(event: 'close', listener: () => void): unknown
  off(event: 'close', listener: () => void): unknown
  destroy(): unknown
}

/**
 * Create a bounded close acknowledger owned by one carrier.
 * The carrier must retain its socket error handler and separately stop associated work.
 * @param timeoutMs - positive timeout in milliseconds within Node's timer range.
 * @returns An idempotent operation per exact socket. Only an observed close acknowledges it;
 * a timeout or setup failure rejects and later calls share that result.
 */
export function createNodeTlsCloseAck(timeoutMs: number): (socket: NodeTlsCloseSource) => Promise<true> {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    throw new RangeError('invalid socket closure timeout')
  }
  const attempts = new WeakMap<NodeTlsCloseSource, Promise<true>>()
  return (socket) => {
    const previous = attempts.get(socket)
    if (previous !== undefined) return previous
    const result = Promise.withResolvers<true>()
    attempts.set(socket, result.promise)
    let settled = false
    const timer = setTimeout(() => { finish(false) }, timeoutMs)
    function finish(closed: boolean): void {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { socket.off('close', onClose) } catch { closed = false }
      if (closed) result.resolve(true)
      else result.reject(new Error('TLS socket closure was not acknowledged'))
    }
    function onClose(): void { finish(true) }
    try {
      socket.once('close', onClose)
      socket.destroy()
    } catch {
      finish(false)
    }
    return result.promise
  }
}
