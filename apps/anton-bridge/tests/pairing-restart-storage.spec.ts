import { expect, test } from 'bun:test'
import { mkdtemp, open, readFile, rename, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { emptyPairingLedger, openPairingLedger } from '../src/pairing-restart.ts'
import type { PairingLedger, PairingLedgerStore } from '../src/pairing-restart.ts'

const grant = { id: 'test-grant', hostId: 'test-host', peerId: 'test-peer', publicKey: 'fixture', scope: 'test', issuedAt: 0, expiresAt: 10 }

type Fault = 'before rename' | 'after directory sync'

async function withLedger(run: (fixture: {
  read: () => Promise<PairingLedger>
  reopen: (fault?: Fault, closeConnections?: () => Promise<true>) => ReturnType<typeof openPairingLedger>
}) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'anton-pairing-storage-'))
  const path = join(dir, 'ledger.json')
  const temp = join(dir, 'pending.json')
  let nextFault: Fault | undefined
  let busy = false
  const read = async (): Promise<PairingLedger> => JSON.parse(await readFile(path, 'utf8')) as PairingLedger
  // Test-only POSIX replacement in a private directory with one fixture owner.
  // This is not a cross-process lock or a power-loss simulation.
  async function replaceFile(value: PairingLedger, fault?: Fault): Promise<void> {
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
  function store(): PairingLedgerStore {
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
    await replaceFile(emptyPairingLedger(grant.hostId))
    await run({
      read,
      async reopen(fault, closeConnections = async () => true) {
        const session = await openPairingLedger({ hostId: grant.hostId, store: store(), closeConnections })
        nextFault = fault
        return session
      },
    })
  } finally { await rm(dir, { recursive: true, force: true }) }
}

test('real ledger retains grants across a clean reopen and refuses an abandoned armed run', async () => {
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
    expect(await read()).toMatchObject({ marker: 'armed', generation: 2 })
    await expect(reopen()).rejects.toThrow(/^pairing ledger unavailable$/)
  })
})

for (const fault of ['before rename', 'after directory sync'] as const) {
  for (const operation of ['insert', 'revoke'] as const) {
    test(`real ledger blocks reopen after ${operation} fails ${fault}`, async () => {
      await withLedger(async ({ read, reopen }) => {
        if (operation === 'revoke') {
          const setup = await reopen()
          await setup.insert(grant)
          await setup.close()
        }
        const session = await reopen(fault)
        const pending = operation === 'insert' ? session.insert(grant) : session.revoke(grant.id)
        await expect(pending).rejects.toThrow(/^pairing ledger unavailable$/)
        expect(() => session.snapshot()).toThrow('pairing ledger unavailable')
        const containsGrant = (fault === 'after directory sync') === (operation === 'insert')
        expect(await read()).toMatchObject({ marker: 'armed', grants: containsGrant ? [grant] : [] })
        await expect(reopen()).rejects.toThrow(/^pairing ledger unavailable$/)
      })
    })
  }

  test(`real ledger clean reopen depends on whether shutdown committed ${fault}`, async () => {
    await withLedger(async ({ read, reopen }) => {
      const session = await reopen(fault)
      await expect(session.close()).rejects.toThrow(/^pairing ledger unavailable$/)
      expect(() => session.snapshot()).toThrow('pairing ledger unavailable')
      if (fault === 'before rename') {
        expect(await read()).toMatchObject({ marker: 'armed', generation: 1 })
        await expect(reopen()).rejects.toThrow(/^pairing ledger unavailable$/)
      } else {
        expect(await read()).toMatchObject({ marker: 'clean', generation: 1 })
        const recovered = await reopen()
        expect(recovered.snapshot()).toEqual([])
        expect(await read()).toMatchObject({ marker: 'armed', generation: 2 })
      }
    })
  })
}
