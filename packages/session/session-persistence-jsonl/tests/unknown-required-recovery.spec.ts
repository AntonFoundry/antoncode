import { Context } from '@deepseek-ai/cordis'
import { SESSION_FORMAT_VERSION, SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import { SessionFormatUnsupportedError } from '@deepseek-ai/dsh-session-persistence'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { generationLogPath, scanLog, SessionLogScanner } from '../src/format.ts'
import { compressZstdFrame } from '../src/zstd.ts'

const header = { type: 'session', version: SESSION_FORMAT_VERSION, id: SessionId('unknown-required-recovery'), createdAt: 1000, isSeeded: false, delegationDepth: 0 }
const start = { type: 'turn/start', seq: 0, time: 1, data: { turn: 1 } }
const unknown = { type: 'future/required', seq: 1, time: 2, data: {} }
const line = (row: object): string => `${JSON.stringify(row)}\n`
const prefix = line(header) + line(start)

describe('unknown required rows after malformed records', () => {
  it.each([unknown, { ...unknown, futureEnvelopeField: 'new metadata' }, { type: 'future/incomplete' }, { ...unknown, seq: 'future-sequence', time: 'future-time' }, { ...unknown, ignorable: false }])('refuses an unknown required row after a malformed complete row', (event) => {
    const bytes = Buffer.from(prefix + '{bad}\n' + line(event))
    expect(() => scanLog(bytes)).toThrow(SessionFormatUnsupportedError)
    expect(() => scanLog(bytes)).toThrow('unknown to this harness and not marked ignorable')
  })

  it('retains the clean scanner contract for a complete unknown row', () => {
    const bytes = Buffer.from(prefix + line(unknown))
    expect(scanLog(bytes)).toMatchObject({ events: [start, unknown], committedBytes: bytes.length })
  })

  it.each(['none', 'zstd'] as const)('refuses %s read and write without truncating the complete unknown row', async (compression) => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-unknown-required-recovery-'))
    const ctx = new Context()
    try {
      await ctx.plugin(JsonlSessionPersistence, { root, compression })
      const plaintext = Buffer.from(prefix + '{bad}\n' + line(unknown))
      const original = compression === 'none' ? plaintext : Buffer.concat([
        await compressZstdFrame(line(header)),
        await compressZstdFrame(line(start) + '{bad}\n' + line(unknown)),
      ])
      const path = generationLogPath(root, undefined, header.id, SESSION_FORMAT_VERSION, compression)
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, original)
      const originalStat = await stat(path)
      for (const access of ['read', 'write'] as const) {
        const operation = async () => {
          const handle = await ctx.sessionPersistence.open(header.id, access)
          try {
            if (access === 'read') await handle.read()
            else await handle.append([{ type: 'turn/end', seq: SessionSeq(1), time: 3, data: { turn: 1, reason: { kind: 'completed' } } }])
          } finally {
            await handle.close()
          }
        }
        await expect(operation()).rejects.toBeInstanceOf(SessionFormatUnsupportedError)
        expect(await readFile(path)).toEqual(original)
        expect(await stat(path)).toMatchObject({ dev: originalStat.dev, ino: originalStat.ino })
      }
    } finally {
      await ctx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    }
  })

  it('continues suppressing ignorable, known and malformed rows in a damaged suffix', () => {
    for (const row of [{ ...unknown, ignorable: true }, { ...start, seq: 1 }, { type: 42 }, ['future/required']]) {
      const bytes = Buffer.from(prefix + '{bad}\n' + line(row))
      expect(scanLog(bytes)).toMatchObject({ events: [start], committedBytes: Buffer.byteLength(prefix) })
    }
  })

  it('ignores an unknown required row without a terminating newline', () => {
    const bytes = Buffer.from(prefix + '{bad}\n' + JSON.stringify(unknown))
    expect(scanLog(bytes)).toMatchObject({ events: [start], committedBytes: Buffer.byteLength(prefix) })
  })

  it('rejects the corrupt suffix if a later completed turn is present', () => {
    const end = { type: 'turn/end', seq: 2, time: 3, data: { turn: 1, reason: { kind: 'completed' } } }
    expect(() => scanLog(Buffer.from(prefix + '{bad}\n' + line(end)))).toThrow('unparsable committed event')
  })

  it('strict scanning rejects the malformed row before processing the suffix', () => {
    const scanner = new SessionLogScanner(Buffer.from(line(header)), 'strict')
    expect(() => { scanner.write(Buffer.from(line(start) + '{bad}\n' + line(unknown))) }).toThrow('unparsable committed event')
  })
})
