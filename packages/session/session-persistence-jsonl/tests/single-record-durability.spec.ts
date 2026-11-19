import { Context } from '@deepseek-ai/cordis'
import { SESSION_FORMAT_VERSION, SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { SessionFormatUnsupportedError } from '@deepseek-ai/dsh-session-persistence'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { appendFile, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { meta } from '../../session-persistence/tests/contract.ts'
import { generationLogPath } from '../src/format.ts'
import { compressZstdFrame } from '../src/zstd.ts'

describe('single-record JSONL durability boundary', () => {
  // Uses a supported event and the current writer/reader. This is a fresh-context
  // reopen check, not a process-crash, power-loss, or released-reader test.
  it.each(['none', 'zstd'] as const)('flushes one supported record and refuses a complete future required record in %s', async (compression) => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-single-record-'))
    const header = meta('single-record')
    const start: SessionEvent = { type: 'turn/start', seq: SessionSeq(0), time: 1, data: { turn: 1 } }
    const end: SessionEvent = { type: 'turn/end', seq: SessionSeq(1), time: 2, data: { turn: 1, reason: { kind: 'completed' } } }
    const writer = new Context()
    const reader = new Context()
    try {
      await writer.plugin(JsonlSessionPersistence, { root, compression })
      const handle = await writer.sessionPersistence.create(header)
      try {
        await handle.append([start])
        await handle.flush()
      } finally { await handle.close() }
      await writer.fiber.dispose()

      await reader.plugin(JsonlSessionPersistence, { root, compression })
      const reopened = await reader.sessionPersistence.open(header.id, 'read')
      try { expect((await reopened.read()).events).toEqual([start]) } finally { await reopened.close() }

      // Model a complete forward-version record, not a malformed or torn tail.
      // The production writer is used only for events it actually supports.
      const path = generationLogPath(root, header.cwd, header.id, SESSION_FORMAT_VERSION, compression)
      const row = `${JSON.stringify({ ...end, type: 'future/required' })}\n`
      await appendFile(path, compression === 'none' ? row : await compressZstdFrame(row))
      const expected = await readFile(path)
      for (const access of ['read', 'write'] as const) {
        await expect(async () => {
          const guarded = await reader.sessionPersistence.open(header.id, access)
          try {
            if (access === 'read') await guarded.read()
            else await guarded.append([end])
          } finally { await guarded.close() }
        }).rejects.toBeInstanceOf(SessionFormatUnsupportedError)
        expect(await readFile(path)).toEqual(expected)
      }
    } finally {
      await reader.fiber.dispose()
      await writer.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    }
  })
})
