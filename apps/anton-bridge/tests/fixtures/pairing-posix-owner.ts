import { withPosixPinLedgerV2Store } from '../../src/pairing-posix-store.ts'
import { openPinLedgerV2 } from '../../src/pairing-restart-v2.ts'

const directory = process.argv[2]!
await withPosixPinLedgerV2Store({ directory, hostId: 'host' }, async (store) => {
  await openPinLedgerV2({ hostId: 'host', store, closeConnections: async () => true })
  await new Promise<void>((resolve) => {
    process.once('disconnect', resolve)
    process.send?.('armed')
  })
})
