/** Offline POSIX owner scope for one pairing coordinator run. */
import { openPairingCoordinatorV2 } from './pairing-coordinator-v2.ts'
import { withPosixPinLedgerV2Store } from './pairing-posix-store.ts'

type CoordinatorOptions<Carrier extends object> = Parameters<typeof openPairingCoordinatorV2<Carrier>>[0]
type Coordinator<Carrier extends object> = Awaited<ReturnType<typeof openPairingCoordinatorV2<Carrier>>>
type ScopedCoordinator<Carrier extends object> = {
  readonly owner: Pick<Coordinator<Carrier>['owner'], 'confirm' | 'confirmTranscript' | 'cancel' | 'revoke'>
  readonly access: Coordinator<Carrier>['access']
}

/**
 * Keep the store lock through terminal admission closure and acknowledged teardown.
 * The existing private ledger must already be provisioned. Only a successful
 * callback followed by successful coordinator shutdown can mark the run clean.
 * @param options - Trusted carrier and teardown adapters and the private ledger directory.
 * @param use - Runs one owner lifetime; shutdown remains private to this scope.
 * @returns The callback result after clean shutdown and lock release.
 */
export async function withPosixPairingOwner<Carrier extends object, T>(
  options: Omit<CoordinatorOptions<Carrier>, 'store'> & { directory: string },
  use: (coordinator: ScopedCoordinator<Carrier>) => Promise<T>,
): Promise<T> {
  return withPosixPinLedgerV2Store(options, async (store) => {
    const { owner, access } = await openPairingCoordinatorV2({ ...options, store })
    let result: T
    try {
      result = await use(Object.freeze({
        owner: Object.freeze({
          confirm: owner.confirm, confirmTranscript: owner.confirmTranscript, cancel: owner.cancel, revoke: owner.revoke,
        }),
        access,
      }))
    } catch (error: unknown) {
      try { await owner.abandon() } catch { /* Preserve the callback error; the ledger stays armed. */ }
      throw error
    }
    await owner.close()
    return result
  })
}
