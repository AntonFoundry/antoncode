/**
 * Durable dismissal of one direct child from its parent's subagent catalogs.
 *
 * Dismissal appends a `subagent/catalog/dismiss` event to the parent Session:
 * the child's own Session, its history, and continuation delivery stay
 * untouched. Validation reads the parent's `subagentCatalog` projection so the
 * dismissed set, the web picker, and `list_agents` stay one source of truth.
 *
 * @module @deepseek-ai/dsh-subagent/dismiss-child
 */

import type { Context } from '@deepseek-ai/cordis'
import { SessionSeq, type Session, type SessionEvent, type SessionId } from '@deepseek-ai/dsh-session'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { appendCatalogDismiss } from './catalog.ts'
import type { SubagentCatalogDismissReceipt, SubagentCatalogDismissRequest } from './control-types.ts'
import { SubagentError } from './error.ts'
import { observeCatalogEntries } from './list-children.ts'

export type { SubagentCatalogDismissReceipt, SubagentCatalogDismissRequest } from './control-types.ts'

/**
 * Validate and append one dismissal. An already-dismissed child resolves
 * without writing; an unknown child rejects with `subagent/unauthorized`.
 * @param ctx - context carrying the session query, live Session store, and persistence.
 * @param request - durable parent/child address.
 * @returns the dismissal acknowledgement after durability.
 * @throws {RemoteError} `subagent/unauthorized` when the parent does not own the child,
 *   otherwise `gateway/internal` for query, projection, or durability failures.
 */
export async function dismissCatalogChild(
  ctx: Context,
  request: SubagentCatalogDismissRequest,
): Promise<SubagentCatalogDismissReceipt> {
  const { parentSessionId, childSessionId } = request
  let entries: Awaited<ReturnType<typeof observeCatalogEntries>>
  try {
    entries = await observeCatalogEntries(ctx, parentSessionId)
  } catch (error: unknown) {
    throw new RemoteError(
      'gateway/internal',
      `subagent dismissal could not read the catalog of "${parentSessionId}"`,
      {},
      { cause: error },
    )
  }
  const entry = entries.find(candidate => candidate.id === childSessionId)
  if (entry === undefined) {
    throw new RemoteError(
      'subagent/unauthorized',
      'subagent does not belong to this parent',
      { childSessionId },
    )
  }
  if (entry.dismissed === true) return { dismissed: true }
  try {
    await appendDismissal(ctx, parentSessionId, childSessionId)
  } catch (error: unknown) {
    throw new RemoteError(
      'gateway/internal',
      `subagent dismissal of "${childSessionId}" failed`,
      {},
      { cause: error },
    )
  }
  return { dismissed: true }
}

/**
 * Append the dismissal to the live parent Session, or through a cold write
 * handle when no live Agent carries it. The live flush must report listener
 * participation, mirroring the message-feedback durability contract.
 * @param ctx - context carrying the live Session store and persistence.
 * @param parentSessionId - parent receiving the dismissal event.
 * @param childSessionId - child being dismissed.
 */
async function appendDismissal(ctx: Context, parentSessionId: SessionId, childSessionId: SessionId): Promise<void> {
  const live = ctx.get('sessions')?.get(parentSessionId)
  if (live !== undefined) {
    appendCatalogDismiss(live, childSessionId)
    if (!(await flushLiveSession(ctx, live))) {
      throw new Error(`subagent dismissal: no durability listener participated for live session '${parentSessionId}'`)
    }
    return
  }
  const persistence = ctx.get('sessionPersistence')
  if (persistence === undefined) {
    throw new SubagentError(
      'dismissing a subagent of an offline parent requires session persistence',
      'SUBAGENT_CONTROL_PERSISTENCE_UNAVAILABLE',
    )
  }
  const handle = await persistence.open(parentSessionId, 'write')
  try {
    const { events } = await handle.read()
    const event: SessionEvent = {
      type: 'subagent/catalog/dismiss',
      seq: SessionSeq(events.length),
      time: Date.now(),
      data: { childId: childSessionId, dismissedAt: Date.now() },
    }
    await handle.append([event])
    await handle.flush()
  } finally {
    await handle.close()
  }
}

/**
 * Run the live Session store's durability checkpoint.
 * @param ctx - context carrying the live Session store.
 * @param live - the live parent Session.
 * @returns whether at least one durability listener participated.
 */
async function flushLiveSession(ctx: Context, live: Session): Promise<boolean> {
  return ctx.get('sessions')?.flush(live) ?? false
}
