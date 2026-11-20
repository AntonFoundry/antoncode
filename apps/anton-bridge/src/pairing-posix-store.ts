/** Exclusive V2 ledger storage for an owner-private local directory on macOS or Linux. */
import { randomUUID } from 'node:crypto'
import { constants as fs } from 'node:fs'
import { lstat, open, rename, unlink, type FileHandle } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { tryLockExclusive } from '@deepseek-ai/node-addon-system/flock'
import { validatePinLedgerV2 } from './pairing-ledger-v2.ts'
import type { PinLedgerV2Store } from './pairing-restart-v2.ts'

const MAX_RECORD_BYTES = 64 * 1024
const READ_PRIVATE = fs.O_RDONLY | fs.O_NOFOLLOW | fs.O_NONBLOCK

function unavailable(): never { throw new Error('POSIX pairing ledger unavailable') }

function missing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}

type Identity = Awaited<ReturnType<typeof statHandle>>
function statHandle(handle: FileHandle) { return handle.stat({ bigint: true }) }

function privateFile(info: Identity, uid: bigint): boolean {
  return info.isFile() && info.uid === uid && (info.mode & 0o7777n) === 0o600n && info.nlink === 1n
}

function sameFile(a: Identity, b: Identity): boolean {
  return a.dev === b.dev && a.ino === b.ino
}

async function readRecord(path: string, uid: bigint): Promise<unknown> {
  const file = await open(path, READ_PRIVATE).catch((error: unknown) => {
    if (missing(error)) return undefined
    throw error
  })
  if (file === undefined) return undefined
  try {
    const info = await statHandle(file)
    if (!privateFile(info, uid) || info.size > BigInt(MAX_RECORD_BYTES)) return unavailable()
    const bytes = Buffer.alloc(MAX_RECORD_BYTES + 1)
    let used = 0
    while (used < bytes.length) {
      const { bytesRead } = await file.read(bytes, used, bytes.length - used, used)
      if (bytesRead === 0) break
      used += bytesRead
    }
    if (used > MAX_RECORD_BYTES) return unavailable()
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, used)))
  } finally { await file.close() }
}

async function replaceRecord(path: string, temporary: string, bytes: Buffer, directory: FileHandle): Promise<void> {
  const file = await open(temporary, fs.O_WRONLY | fs.O_CREAT | fs.O_EXCL | fs.O_NOFOLLOW, 0o600)
  let renamed = false
  try {
    try {
      await file.chmod(0o600)
      await file.writeFile(bytes)
      await file.sync()
    } finally { await file.close() }
    await rename(temporary, path)
    renamed = true
    await directory.sync()
  } finally {
    // Never touch a temporary name we did not create or a destination after rename.
    if (!renamed) await unlink(temporary)
  }
}

/**
 * Hold a nonblocking native flock while the callback owns the V2 store.
 * The caller provides a stable existing 0700 directory on a local filesystem;
 * all owners must respect the lock and must never remove or replace it or its directory.
 * The callback must cover the entire ledger run, including connection teardown and close.
 * This adapter does not provision, recover or mark a ledger clean by itself.
 * @param options - absolute private directory and expected ledger host.
 * @param use - owner operation; the store is usable only within this scope.
 * @returns the owner result after releasing its descriptors.
 */
export async function withPosixPinLedgerV2Store<T>(
  options: { directory: string; hostId: string }, use: (store: PinLedgerV2Store) => Promise<T>,
): Promise<T> {
  const { directory, hostId } = options
  if ((process.platform !== 'darwin' && process.platform !== 'linux') || !isAbsolute(directory)) return unavailable()
  const effectiveUser = process.geteuid?.()
  if (effectiveUser === undefined) return unavailable()
  const uid = BigInt(effectiveUser)
  const lockPath = join(directory, 'pairing.lock')
  const recordPath = join(directory, 'pairing-v2.json')
  const dir = await open(directory, READ_PRIVATE | fs.O_DIRECTORY)
  try {
    const dirInfo = await statHandle(dir)
    if (!dirInfo.isDirectory() || dirInfo.uid !== uid || (dirInfo.mode & 0o7777n) !== 0o700n) return unavailable()
    const lock = await open(lockPath, fs.O_RDWR | fs.O_CREAT | fs.O_NOFOLLOW | fs.O_NONBLOCK, 0o600)
    try {
      const lockInfo = await statHandle(lock)
      if (!privateFile(lockInfo, uid)) return unavailable()
      await tryLockExclusive(lock.fd)
      async function checkPaths(): Promise<void> {
        const current = await lstat(lockPath, { bigint: true })
        const currentDir = await lstat(directory, { bigint: true })
        if (!privateFile(current, uid) || !sameFile(lockInfo, current)
          || !currentDir.isDirectory() || currentDir.uid !== uid || (currentDir.mode & 0o7777n) !== 0o700n
          || !sameFile(dirInfo, currentDir)) return unavailable()
      }
      await checkPaths()
      let accepting = true
      let faulted = false
      let pending: Promise<true> | undefined
      let lastWrite: Promise<true> | undefined
      const store: PinLedgerV2Store = {
        update(replace) {
          if (!accepting || pending !== undefined || faulted) return Promise.reject(new Error('POSIX pairing ledger unavailable'))
          const write = (async (): Promise<true> => {
            let current: unknown
            try {
              await checkPaths()
              current = await readRecord(recordPath, uid)
              if (current !== undefined) current = validatePinLedgerV2(current, hostId)
            } catch { faulted = true; return unavailable() }
            // A callback refusal occurs before any replacement and is not an ambiguous write.
            const next = validatePinLedgerV2(replace(current), hostId)
            try {
              await checkPaths()
              await replaceRecord(recordPath, join(directory, `.pairing-${randomUUID()}.tmp`),
                Buffer.from(JSON.stringify(next)), dir)
              await checkPaths()
            } catch { faulted = true; return unavailable() }
            return true
          })()
          pending = write
          lastWrite = write
          const settle = () => { pending = undefined }
          // Observe detached failures without changing the promise returned to the owner.
          void write.then(settle, settle)
          return write
        },
      }
      let result: T
      try {
        result = await use(store)
      } catch (error: unknown) {
        accepting = false
        // Keep the lock until the write settles without replacing the owner's error.
        await pending?.then(() => undefined, () => undefined)
        throw error
      }
      accepting = false
      await lastWrite
      return result
    } finally { await lock.close() }
  } finally { await dir.close() }
}
