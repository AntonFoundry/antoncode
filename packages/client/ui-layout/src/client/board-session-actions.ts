/** Exact-pane Session commands. */
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** Session operations captured by the layout's apply closure, never passed to components. */
type BoardSessions = Pick<ISessions, 'using' | 'subagentAddress'>

/**
 * Create board callbacks with temporary operation ownership and unchanged failures.
 * Commands release their reference after settlement, including acquisition cancellation;
 * neither command changes navigation.
 * @param sessions - injected Session Controller operations owned by the layout plugin.
 * @param signal - plugin lifetime signal; cancels acquisition and prompt admission.
 * @returns exact-pane callbacks; command rejection preserves the original error object.
 */
export function createBoardSessionActions(sessions: BoardSessions, signal?: AbortSignal): {
  interruptSession: (paneId: string) => Promise<void>
  promptSession: (paneId: string, text: string, mode: 'queue' | 'steer') => Promise<void>
} {
  return {
    interruptSession: async (paneId: string): Promise<void> => {
      const id = paneId as SessionId
      await sessions.using(sessions.subagentAddress(id) ?? id, { source: 'controllerOperation', signal }, async (reference) => {
        signal?.throwIfAborted()
        const result = await reference.binding.session.cancel()
        if (!result.ok) throw result.error
      })
    },
    promptSession: async (paneId: string, text: string, mode: 'queue' | 'steer'): Promise<void> => {
      const id = paneId as SessionId
      await sessions.using(sessions.subagentAddress(id) ?? id, { source: 'controllerOperation', signal }, async (reference) => {
        signal?.throwIfAborted()
        const result = await reference.binding.session.prompt([{ type: 'text', text }], mode, signal)
        if (!result.ok) throw result.error
      })
    },
  }
}
