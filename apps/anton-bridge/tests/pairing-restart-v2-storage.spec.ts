import { expect, test } from 'bun:test'
import { mkdtemp, open, readFile, rename, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { emptyPairingLedger } from '../src/pairing-restart.ts'
import { emptyPinLedgerV2, openPinLedgerV2, type PinLedgerV2Store } from '../src/pairing-restart-v2.ts'

const grant = {
  version: 2, id: 'test-grant', hostId: 'test-host', peerId: 'test-peer', hostLeafSha256: 'a'.repeat(64),
  peerLeafSha256: 'b'.repeat(64), role: 'device', scope: 'pairing', issuedAt: 1, expiresAt: 10,
}

type Fault = 'before rename' | 'after directory sync'

async function withLedger(run: (fixture: {
  read: () => Promise<unknown>
  reopen: (fault?: Fault, closeConnections?: () => Promise<true>) => ReturnType<typeof openPinLedgerV2>
  bytes: () => Promise<string>
}) => Promise<void>, initial: unknown = emptyPinLedgerV2(grant.hostId)): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'anton-pairing-storage-'))
  const path = join(dir, 'ledger.json')
  const temp = join(dir, 'pending.json')
  let nextFault: Fault | undefined
  let busy = false
  const read = async (): Promise<unknown> => JSON.parse(await readFile(path, 'utf8'))
  // Test-only POSIX replacement in a private directory with one fixture owner.
  // This is not a cross-process lock or a power-loss simulation.
  async function replaceFile(value: unknown, fault?: Fault): Promise<void> {
    const file = await open(temp, 'wx', 0o600)
    try {
      await file.writeFile(JSON.stringify(value))
      await file.sync()
    } finally { await file.close() }
    if (fault === 'before rename') throw new Error('injected pre-rename fault')
    await rename(temp, path)
    const parent = await open(dir, 'r')
    try { await parent.sync() } finally { await parent.close() }
    if (fault === 'after directory sync') throw new Error('injected lost acknowledgement')
  }
  function store(): PinLedgerV2Store {
    return {
      async update(replace) {
        if (busy) throw new Error('fixture writer busy')
        busy = true
        try {
          const next = replace(await read())
          const fault = nextFault
          nextFault = undefined
          await replaceFile(next, fault)
          return true
        } finally { busy = false }
      },
    }
  }
  try {
    await replaceFile(initial)
    await run({
      read,
      bytes: () => readFile(path, 'utf8'),
      async reopen(fault, closeConnections = async () => true) {
        const session = await openPinLedgerV2({ hostId: grant.hostId, store: store(), closeConnections })
        nextFault = fault
        return session
      },
    })
  } finally { await rm(dir, { recursive: true, force: true }) }
}

test('real V2 ledger retains grants across a clean reopen and refuses an abandoned armed run', async () => {
  await withLedger(async ({ read, reopen }) => {
    const first = await reopen(undefined, async () => {
      expect(await read()).toMatchObject({ marker: 'armed', generation: 1 })
      return true
    })
    await first.insert(grant)
    await first.close()
    expect(await read()).toMatchObject({ marker: 'clean', generation: 1, grants: [grant] })
    const second = await reopen()
    expect(second.snapshot()).toEqual([grant])
    await second.revoke(grant.id)
    await second.close()
    const third = await reopen()
    expect(third.snapshot()).toEqual([])
    expect(await read()).toMatchObject({ marker: 'armed', generation: 3 })
    await expect(reopen()).rejects.toThrow(/^V2 pairing ledger unavailable$/)
  })
})

for (const fault of ['before rename', 'after directory sync'] as const) {
  for (const operation of ['insert', 'revoke'] as const) {
    test(`real V2 ledger blocks reopen after ${operation} fails ${fault}`, async () => {
      await withLedger(async ({ read, reopen }) => {
        if (operation === 'revoke') {
          const setup = await reopen()
          await setup.insert(grant)
          await setup.close()
        }
        const session = await reopen(fault)
        const pending = operation === 'insert' ? session.insert(grant) : session.revoke(grant.id)
        await expect(pending).rejects.toThrow(/^V2 pairing ledger unavailable$/)
        expect(() => session.snapshot()).toThrow('V2 pairing ledger unavailable')
        const containsGrant = (fault === 'after directory sync') === (operation === 'insert')
        expect(await read()).toMatchObject({ marker: 'armed', grants: containsGrant ? [grant] : [] })
        await expect(reopen()).rejects.toThrow(/^V2 pairing ledger unavailable$/)
      })
    })
  }

  test(`real V2 ledger clean reopen depends on whether shutdown committed ${fault}`, async () => {
    await withLedger(async ({ read, reopen }) => {
      const session = await reopen(fault)
      await expect(session.close()).rejects.toThrow(/^V2 pairing ledger unavailable$/)
      expect(() => session.snapshot()).toThrow('V2 pairing ledger unavailable')
      if (fault === 'before rename') {
        expect(await read()).toMatchObject({ marker: 'armed', generation: 1 })
        await expect(reopen()).rejects.toThrow(/^V2 pairing ledger unavailable$/)
      } else {
        expect(await read()).toMatchObject({ marker: 'clean', generation: 1 })
        const recovered = await reopen()
        expect(recovered.snapshot()).toEqual([])
        expect(await read()).toMatchObject({ marker: 'armed', generation: 2 })
      }
    })
  })
}

test('real V2 ledger rejects a V1 file without changing its bytes', async () => {
  await withLedger(async ({ bytes, reopen }) => {
    const original = await bytes()
    await expect(reopen()).rejects.toThrow(/^V2 pairing ledger unavailable$/)
    expect(await bytes()).toBe(original)
  }, emptyPairingLedger(grant.hostId))
})
