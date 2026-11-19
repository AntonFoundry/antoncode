/** Owns a publisher whose stdin remains open for the lifetime of the bridge. */
export interface BonjourPublisher {
  close(): void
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
}): () => void {
  if (!options.enabled || !options.lanEnabled) return () => {}
  let publisher: BonjourPublisher | undefined
  try { publisher = options.launch(options.port) } catch (error) { options.warn(error) }
  return () => {
    const owned = publisher
    publisher = undefined
    try { owned?.close() } catch (error) { options.warn(error) }
  }
}
