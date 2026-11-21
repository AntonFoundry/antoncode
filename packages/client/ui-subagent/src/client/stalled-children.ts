/**
 * Which direct children of a session are worth a "resume stalled" press.
 *
 * The Host decides exactly which children it revives from each child's own log
 * and reports the rest as skipped, so this is only the client's cheap signal
 * for when to offer the control. It reads facts the Client already holds — the
 * parent's catalog, each child's projected outcome and timing, and live
 * activity — and deliberately leaves out an `aborted` ending: a user stop and
 * a host stop both fold to it, and a child the user stopped on purpose must
 * not invite a resume.
 */

import type { SessionProjectionMap, SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** Last-turn endings the Host revives and the Client can name with certainty. */
const STALLED_STOP_REASONS: ReadonlySet<string> = new Set(['error', 'max-tokens'])

/**
 * Count the continuable direct children that look stalled: not running, and
 * either failed or hit the output ceiling on their last turn, or stopped
 * inside a turn that never closed.
 * @param entries - the parent's projected direct-child catalog.
 * @param summaries - session summaries carrying each child's projected values.
 * @param running - whether a child is inside a turn right now.
 * @returns how many children the control would offer to resume.
 */
export function stalledChildCount(
  entries: readonly SessionProjectionMap['subagentCatalog'][number][],
  summaries: Readonly<Record<SessionId, SessionSummary | undefined>>,
  running: (id: SessionId) => boolean,
): number {
  let count = 0
  for (const entry of entries) {
    if (entry.mode !== 'continuable' || entry.dismissed === true || running(entry.id)) continue
    const values = summaries[entry.id]?.projectionValues
    const stopReason = values?.subagentOutcome?.stopReason
    const openTurn = values?.subagentTiming?.active !== undefined
    if (openTurn || (stopReason !== undefined && STALLED_STOP_REASONS.has(stopReason))) count += 1
  }
  return count
}
