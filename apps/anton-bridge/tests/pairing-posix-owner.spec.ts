import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { withPosixPairingOwner } from '../src/pairing-posix-owner.ts'
import { withPosixPinLedgerV2Store } from '../src/pairing-posix-store.ts'
import { emptyPinLedgerV2 } from '../src/pairing-restart-v2.ts'
import type { PinGrantV2 } from '../src/pairing-ledger-v2.ts'

const grant: PinGrantV2 = {
  version: 2, id: 'grant', hostId: 'host', peerId: 'peer', hostLeafSha256: 'a'.repeat(64),
  peerLeafSha256: 'b'.repeat(64), role: 'device', scope: 'pairing', issuedAt: 1, expiresAt: 100,
}

describe.skipIf(process.platform !== 'darwin' && process.platform !== 'linux')('POSIX pairing owner', () => {
  it.each(['normal', 'throw', 'fault'] as const)('gates escaped handoffs and holds the lock through %s teardown', async (exit) => {
    const directory = await mkdtemp(join(tmpdir(), 'anton-pairing-owner-'))
    const options = { directory, hostId: grant.hostId }
    const teardown = Promise.withResolvers<undefined>()
    const entered = Promise.withResolvers<undefined>()
    const carrier = {}
    const ownerError = new Error('owner callback failed')
    let allows: () => boolean = () => false
    let calls = 0
    try {
      await withPosixPinLedgerV2Store(options, store => store.update(() => emptyPinLedgerV2(grant.hostId)))
      const run = withPosixPairingOwner({
        ...options,
        now: () => 2,
        verifyCarrier: input => input === carrier ? {
          ...grant, hostNotBefore: 1, hostNotAfter: 100, peerNotBefore: 1, peerNotAfter: 100,
        } : undefined,
        async closeGrantConnections(): Promise<true> { throw new Error('injected invalidation fault') },
        async closeConnections(): Promise<true> {
          calls++
          entered.resolve(undefined)
          await teardown.promise
          return true
        },
      }, async ({ owner, access }) => {
        expect(await access.redeem(owner.confirm(carrier, grant), carrier)).toBe(true)
        const reference = access.bind(carrier, grant.id, grant.scope)!
        allows = () => access.allows(reference, carrier, grant.scope)
        expect(allows()).toBe(true)
        if (exit === 'throw') throw ownerError
        if (exit === 'fault') await expect(owner.revoke(grant.id)).rejects.toThrow('unavailable')
        return 'finished'
      })
      const result = run.then(value => ({ value }), (error: unknown) => ({ error }))
      try {
        await Promise.race([entered.promise, result.then(() => { throw new Error('Owner settled before teardown') })])
        expect(allows()).toBe(false)
        await expect(withPosixPinLedgerV2Store(options, async () => {})).rejects.toMatchObject({
          code: expect.stringMatching(/^E(AGAIN|WOULDBLOCK)$/u),
        })
      } finally {
        teardown.resolve(undefined)
        await result
      }
      if (exit === 'normal') expect(await result).toEqual({ value: 'finished' })
      else if (exit === 'throw') expect(await result).toEqual({ error: ownerError })
      else expect(await result).toEqual({ error: new Error('V2 pairing coordinator unavailable') })
      expect(allows()).toBe(false)
      expect(calls).toBe(1)
      expect(JSON.parse(await readFile(join(directory, 'pairing-v2.json'), 'utf8'))).toMatchObject({
        marker: exit === 'normal' ? 'clean' : 'armed',
      })
      await withPosixPinLedgerV2Store(options, async () => {})
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
})
