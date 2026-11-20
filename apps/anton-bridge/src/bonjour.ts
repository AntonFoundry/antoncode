/** Owns a publisher whose stdin remains open for the lifetime of the bridge. */
export interface BonjourPublisher {
  close(): void | Promise<void>
}

/**
 * Start optional advertisement after the LAN listener has bound.
 * @param options - explicit opt-in, actual listener port and injectable launcher.
 * @returns idempotent shutdown; failures do not interrupt LAN access.
 */
export function startBonjour(options: {
  enabled: boolean
  lanEnabled: boolean
  port: number
  launch: (port: number) => BonjourPublisher
  warn: (error: unknown) => void
}): () => Promise<void> {
  if (!options.enabled || !options.lanEnabled) return async () => {}
  let publisher: BonjourPublisher | undefined
  try { publisher = options.launch(options.port) } catch (error) { options.warn(error) }
  let stopping: Promise<void> | undefined
  return () => stopping ??= Promise.resolve().then(async () => {
    try { await publisher?.close() } catch (error) { options.warn(error) }
  })
}

/** Close the ownership pipe, then force termination if the helper stalls. */
export async function stopBonjourProcess(child: {
  stdin: { end(): unknown }
  exited: Promise<number>
  kill(signal: 'SIGKILL'): void
}, timeoutMs = 500): Promise<void> {
  child.stdin.end()
  const wait = async (): Promise<boolean> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([child.exited.then(() => true), new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs)
      })])
    } finally { clearTimeout(timer) }
  }
  if (await wait()) return
  child.kill('SIGKILL')
  if (!await wait()) throw new Error('Bonjour publisher did not exit after termination')
}
