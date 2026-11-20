import { fork } from 'node:child_process'
import { once } from 'node:events'
import { chmod, link, lstat, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { withPosixPinLedgerV2Store } from '../src/pairing-posix-store.ts'
import { emptyPinLedgerV2, openPinLedgerV2, type PinLedgerV2Store } from '../src/pairing-restart-v2.ts'

const hostId = 'host'
const roots: string[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})
async function setup() {
  const directory = await mkdtemp(join(tmpdir(), 'anton-pairing-posix-test-'))
  roots.push(directory)
  const own = <T>(use: (store: PinLedgerV2Store) => Promise<T>) => withPosixPinLedgerV2Store({ directory, hostId }, use)
  return { directory, own, record: join(directory, 'pairing-v2.json'), lock: join(directory, 'pairing.lock') }
}
const openRun = (store: PinLedgerV2Store) => openPinLedgerV2({ hostId, store, closeConnections: async () => true })
const empty = () => emptyPinLedgerV2(hostId)

// Run under the Node-backed Vitest lane: the subprocess uses Node's TypeScript stripping.
describe.skipIf(process.platform !== 'darwin' && process.platform !== 'linux')('POSIX pairing store', () => {
  it('persists a clean reopen and does not reuse a released store', async () => {
    const { own, record, lock } = await setup()
    const released = await own(async (store) => {
      await store.update(empty)
      await (await openRun(store)).close()
      return store
    })
    await expect(released.update(empty)).rejects.toThrow('unavailable')
    const lockBefore = await lstat(lock)
    await own(async (store) => { await (await openRun(store)).close() })
    expect(JSON.parse(await readFile(record, 'utf8'))).toMatchObject({ generation: 2, marker: 'clean' })
    expect((await lstat(record)).mode & 0o777).toBe(0o600)
    expect((await lstat(lock)).ino).toBe(lockBefore.ino)
  })

  it('excludes another process and refuses the armed ledger after holder death', async () => {
    const { own, directory, record } = await setup()
    await own(store => store.update(empty))
    const child = fork(fileURLToPath(new URL('./fixtures/pairing-posix-owner.ts', import.meta.url)), [directory], { execArgv: [] })
    const exited = once(child, 'exit')
    try {
      const ready = await Promise.race([once(child, 'message').then(([message]) => message), exited.then(() => 'early exit')])
      expect(ready).toBe('armed')
      let entered = false
      await expect(own(async () => { entered = true })).rejects.toMatchObject({ code: expect.stringMatching(/^E(AGAIN|WOULDBLOCK)$/u) })
      expect(entered).toBe(false)
    } finally {
      child.kill('SIGKILL')
      await exited
    }
    const before = await readFile(record)
    await expect(own(openRun)).rejects.toThrow('V2 pairing ledger unavailable')
    expect(await readFile(record)).toEqual(before)
    expect(JSON.parse(before.toString())).toMatchObject({ marker: 'armed', generation: 1 })
  })

  it('refuses unsafe directory permissions, linked locks, and symlink ledgers', async () => {
    const { own, directory, lock, record } = await setup()
    await chmod(directory, 0o755)
    await expect(own(openRun)).rejects.toThrow('unavailable')
    await chmod(directory, 0o700)
    const unrelated = join(directory, 'unrelated')
    await writeFile(unrelated, 'unchanged', { mode: 0o600 })
    await link(unrelated, lock)
    await expect(own(openRun)).rejects.toThrow('unavailable')
    const other = await setup()
    await symlink(unrelated, other.record)
    await expect(other.own(openRun)).rejects.toThrow('unavailable')
    expect(await readFile(unrelated, 'utf8')).toBe('unchanged')
    expect(await lstat(record).catch(() => undefined)).toBeUndefined()
  })

  it('rejects a successful owner return when its detached write fails', async () => {
    const { own, record } = await setup()
    await writeFile(record, '{"version":1}', { mode: 0o600 })
    await expect(own(async (store) => {
      void store.update(empty)
      return 'not an acknowledgment'
    })).rejects.toThrow('unavailable')
  })

  it('keeps the owner error when its detached write also fails', async () => {
    const { own, record } = await setup()
    await writeFile(record, '{"version":1}', { mode: 0o600 })
    const ownerError = new Error('owner failed')
    await expect(own(async (store) => {
      void store.update(empty)
      throw ownerError
    })).rejects.toBe(ownerError)
    await own(async () => {})
  })

  it('preserves corrupt or oversized records even on explicit update', async () => {
    const { own, record } = await setup()
    for (const bytes of ['{"version":1}', ' '.repeat(65_537)]) {
      await writeFile(record, bytes, { mode: 0o600 })
      await expect(own(store => store.update(empty))).rejects.toThrow('unavailable')
      expect(await readFile(record, 'utf8')).toBe(bytes)
    }
  })
})
