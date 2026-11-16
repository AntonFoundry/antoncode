/** Keep the child live until its parent has observed the denied model switch. */
export const name = 'model-switch-denial-order'
export const inject = ['agents', 'tools']

/** Install a cancellable scenario-local ordering barrier. */
export function apply(ctx) {
  const denied = Promise.withResolvers()
  void denied.promise.catch(() => undefined)
  let parentId
  ctx.effect(() => () => denied.reject(new Error('model switch fixture disposed')))
  ctx.on('tools/execute', (exec, next) => {
    if (exec.name === 'subagent') parentId = exec.agent.id
    return next()
  })
  ctx.on('session/event', (session, event) => {
    if (session.id === parentId && event.type === 'tool/result' && event.data.message.source.callId === 'call_switch') denied.resolve()
  })
  ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
    if (parentId === undefined || agent.session.header.parentSession !== parentId) return next()
    signal.throwIfAborted()
    const cancelled = Promise.withResolvers()
    const abort = () => cancelled.reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    try {
      await Promise.race([denied.promise, cancelled.promise])
      signal.throwIfAborted()
      return await next()
    } finally { signal.removeEventListener('abort', abort) }
  })
}
