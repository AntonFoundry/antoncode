import { startBonjourCandidates, type BonjourCandidate } from './bonjour-candidates.ts'
import { createBonjourFrameParser, type BonjourFrame } from './bonjour-frames.ts'

/** An already acquired child; the caller owns launch and bounded close. */
export interface BonjourBrowserChild {
  readonly stdout: ReadableStream<Uint8Array>
  readonly exited: PromiseLike<number>
  close(): void | Promise<void>
}

/**
 * Track untrusted hints from an injected child, without launching or connecting.
 * EOF, exit, failure and explicit stop synchronously clear hints when observed.
 * @param options - child and nondecreasing monotonic clock in milliseconds.
 * @returns current hints, idempotent shutdown, and terminal cleanup outcome.
 */
export function trackBonjourChild(options: { child: BonjourBrowserChild; now: () => number }): {
  snapshot(): readonly BonjourCandidate[]
  stop(): Promise<void>
  done: Promise<void>
} {
  let update: ((record: unknown) => void) | undefined
  const tracker = startBonjourCandidates({ enabled: true, now: options.now, feed: {
    subscribe(next) {
      update = next
      return () => { update = undefined }
    },
  } })
  const parser = createBonjourFrameParser((frame: BonjourFrame) => {
    update?.(frame.kind === 'upsert' ? { ...frame, ttlMs: 120_000 } : frame)
  })
  const terminal = Promise.withResolvers<void>()
  // An observer may await done after autonomous exit; avoid an unhandled rejection meanwhile.
  void terminal.promise.catch(() => {})
  let ended = false
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  const stop = (failed = false): Promise<void> => {
    if (ended) return terminal.promise
    ended = true
    tracker.stop()
    void reader?.cancel().catch(() => {})
    void Promise.resolve().then(() => options.child.close()).then(() => {
      if (failed) terminal.reject(new Error('Bonjour browser feed failed'))
      else terminal.resolve()
    }, () => terminal.reject(new Error('Bonjour browser cleanup failed')))
    return terminal.promise
  }
  // Subscribe before reading so a child exit invalidates any buffered frames.
  void Promise.resolve(options.child.exited).then((code) => { void stop(code !== 0) }, () => { void stop(true) })
  try { reader = options.child.stdout.getReader() } catch { void stop(true) }
  if (reader !== undefined) {
    const owned = reader
    void (async () => {
      try {
        while (!ended) {
          const result = await owned.read()
          if (ended) break
          if (result.done) { parser.end(); void stop(); break }
          parser.push(result.value)
        }
      } catch { void stop(true) } finally { owned.releaseLock() }
    })()
  }
  return { snapshot: tracker.snapshot, stop: () => stop(), done: terminal.promise }
}
