const MAX_FRAME = 288
const MAX_ID = '18446744073709551615'

/** An untrusted native browser observation, without expiry or authority. */
export type BonjourFrame = Readonly<{ kind: 'remove'; id: string }
  | { kind: 'upsert'; id: string; host: string; port: number }>

function parseFrame(line: string): BonjourFrame | undefined {
  const [kind, id, host, port, ...extra] = line.split('\t')
  if (id === undefined || !/^[1-9][0-9]{0,19}$/.test(id) || (id.length === 20 && id > MAX_ID)) return undefined
  if (kind === 'remove' && host === undefined) return { kind, id }
  if (kind !== 'upsert' || host === undefined || port === undefined || extra.length !== 0
    || host.length > 253 || !host.toLowerCase().endsWith('.local')
    || !host.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))
    || !/^[1-9][0-9]{0,4}$/.test(port) || Number(port) > 65535) return undefined
  return { kind, id, host: host.toLowerCase(), port: Number(port) }
}

/**
 * Decode LF-delimited ASCII frames from one native browser feed. A malformed frame,
 * partial EOF, or callback failure permanently closes the parser. Earlier emitted
 * hints are not rolled back; the caller must clear them on failure or EOF.
 * @param emit - synchronous recipient for each validated frame.
 * @returns incremental push and EOF handlers; no process or network ownership.
 */
export function createBonjourFrameParser(emit: (frame: BonjourFrame) => void): {
  push(chunk: Uint8Array): void
  end(): void
} {
  let line = ''
  let closed = false
  let busy = false
  const fail = (): never => {
    line = ''
    closed = true
    throw new Error('Invalid or closed Bonjour frame stream')
  }
  return {
    push(chunk) {
      if (closed || busy) fail()
      busy = true
      try {
        for (const byte of chunk) {
          if (closed) fail()
          if (byte === 10) {
            const frame = parseFrame(line) ?? fail()
            line = ''
            emit(frame)
            if (closed) fail()
          } else {
            if (line.length === MAX_FRAME - 1 || (byte !== 9 && (byte < 32 || byte > 126))) fail()
            line += String.fromCharCode(byte)
          }
        }
      } catch (error) {
        line = ''
        closed = true
        throw error
      } finally { busy = false }
    },
    end() {
      if (closed || busy || line.length !== 0) fail()
      closed = true
    },
  }
}
