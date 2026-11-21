/**
 * Resume of stalled continuable descendants: one host-side operation that
 * delivers the same "continue" a human would send to every direct or nested
 * child whose last turn stopped for a reason the user did not choose.
 *
 * Classification reads only the child's own durable log, so the result is the
 * same for a loaded child, a stored child, and a child left mid-turn by a
 * stopped host. Deliberate stops are never undone: a turn cancelled by the
 * user, or by an ancestor through `interrupt_agent`, stays stopped until a
 * human or that ancestor sends the child a message.
 *
 * @module @deepseek-ai/dsh-subagent
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ContentBlock, MessageId, MessageSource } from '@deepseek-ai/dsh-llm'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import { SubagentError } from './error.ts'
import { listDescendants } from './list-children.ts'

/** Why a child's last turn stopped without finishing and without a deliberate stop. */
export type StalledCause =
  /** The log ends inside a turn: the host stopped while the child was working. */
  | 'open-turn'
  /** A cold read closed a crash-orphaned turn. */
  | 'interrupted'
  /** The child's agent was disposed (host stop or teardown) while it was working. */
  | 'disposed'
  /** A cancellation whose cause was not recorded (imported or legacy logs). */
  | 'unattributed-cancel'
  /** The turn failed, typically a provider or network error. */
  | 'error'
  /** The turn reached its output-token ceiling. */
  | 'max-tokens'

/** Why a child is left alone. */
export type SettledReason =
  | 'not-started'
  | 'completed'
  | 'blocked'
  | 'forked'
  /** The human stopped this child's turn. */
  | 'user-stopped'
  /** An ancestor stopped this child's turn through `interrupt_agent`. */
  | 'parent-stopped'
  /** A policy hook cancelled this child's turn. */
  | 'hook-stopped'

/** Outcome of classifying one child's own event suffix. */
export type ChildTurnVerdict =
  | { readonly kind: 'stalled'; readonly cause: StalledCause; readonly since: number }
  | { readonly kind: 'settled'; readonly reason: SettledReason }

/** Stalled causes a stopped host produces; the only ones restart recovery retries. */
const HOST_STOP_CAUSES: ReadonlySet<StalledCause> = new Set<StalledCause>(['open-turn', 'interrupted', 'disposed'])

/**
 * Decide whether a child's last turn stalled, from its own events alone.
 * @param events - the child's own event suffix, oldest first.
 * @returns `stalled` with its cause and the time its last turn began, or
 *   `settled` with the reason the child must be left alone.
 */
export function classifyChildTurns(events: readonly SessionEvent[]): ChildTurnVerdict {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type === 'turn/start') {
      return { kind: 'stalled', cause: 'open-turn', since: event.time }
    }
    if (event?.type !== 'turn/end') continue
    const since = lastTurnStart(events, index)
    const reason = event.data.reason
    switch (reason.kind) {
      case 'completed': return { kind: 'settled', reason: 'completed' }
      case 'blocked': return { kind: 'settled', reason: 'blocked' }
      case 'forked': return { kind: 'settled', reason: 'forked' }
      case 'error': return { kind: 'stalled', cause: 'error', since }
      case 'max-tokens': return { kind: 'stalled', cause: 'max-tokens', since }
      case 'interrupted': return { kind: 'stalled', cause: 'interrupted', since }
      case 'aborted':
        switch (reason.reason.kind) {
          case 'user': return { kind: 'settled', reason: 'user-stopped' }
          case 'parent': return { kind: 'settled', reason: 'parent-stopped' }
          case 'hook': return { kind: 'settled', reason: 'hook-stopped' }
          case 'disposed': return { kind: 'stalled', cause: 'disposed', since }
          case 'legacy': return { kind: 'stalled', cause: 'unattributed-cancel', since }
          /* v8 ignore next 2 -- `AgentCancelCause` is closed; an unnamed cause is treated as deliberate. */
          default: return { kind: 'settled', reason: 'user-stopped' }
        }
      /* v8 ignore next 2 -- `TurnEndReason` is merge-extensible; an unknown ending is never retried. */
      default: return { kind: 'settled', reason: 'completed' }
    }
  }
  return { kind: 'settled', reason: 'not-started' }
}

/** Time the turn that `end` closes began, falling back to the closing event's own time. */
function lastTurnStart(events: readonly SessionEvent[], end: number): number {
  for (let index = end - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type === 'turn/start') return event.time
  }
  return events[end]?.time ?? 0
}

/** Which stalled children one resume pass may revive. */
export type ResumeScope =
  /** Every stalled cause: what a human clicking resume on the whole tree means. */
  | 'all-stalled'
  /** Only turns a stopped host left behind: what an automatic restart recovery may retry. */
  | 'host-stop'

/** Inputs of one resume pass. */
export interface ResumeTreeOptions {
  /** Which stalled children to revive. */
  readonly scope: ResumeScope
  /** Ignore stalls whose turn began longer ago than this many milliseconds; omitted means no limit. */
  readonly maxAgeMs?: number
  /** Cancellation checked between children and while reading catalogs. */
  readonly signal?: AbortSignal
}

/** Why a child was not resumed by this pass. */
export type ResumeSkipReason =
  | SettledReason
  | 'running'
  | 'in-flight'
  | 'not-host-stop'
  | 'too-old'
  | 'parent-not-live'

/** What one resume pass did. */
export interface SubagentResumeReport {
  /** Children that accepted the continuation message, in catalog pre-order. */
  readonly resumed: readonly SessionId[]
  /** Children left alone, with the reason. */
  readonly skipped: readonly { readonly id: SessionId; readonly reason: ResumeSkipReason }[]
  /** Children whose delivery failed; the pass continues past each failure. */
  readonly failed: readonly { readonly id: SessionId; readonly message: string }[]
}

/** The host message a resumed child receives: the same words a human would type. */
export const RESUME_CONTINUATION_TEXT = 'continue'

/** Host dependency that queues one human-attributed prompt as the child's next turn. */
export type QueueResumePrompt = (
  parent: Agent,
  childId: SessionId,
  content: ContentBlock[],
  source: MessageSource,
  signal: AbortSignal,
) => Promise<MessageId>

/**
 * Deliver "continue" to every stalled continuable descendant of `root`.
 *
 * Children are visited in catalog pre-order, so a resumed parent is live
 * before its own stalled children are reached. Children that are running,
 * finished, deliberately stopped, or already receiving a continuation from an
 * overlapping pass are skipped, which makes the operation idempotent. One
 * child's failure never blocks the others.
 * @param ctx - context carrying agents, sessions, and session query.
 * @param root - exact live Agent whose descendants are revived.
 * @param inFlight - ids with a continuation currently being delivered; owned by the caller across passes.
 * @param queue - delivery of the host-authored continuation message.
 * @param options - scope, age limit, and cancellation.
 * @returns the resumed, skipped, and failed children.
 * @throws {@link SubagentError} when `root` is stale or descendant discovery is unavailable.
 */
export async function resumeStalledDescendants(
  ctx: Context,
  root: Agent,
  inFlight: Set<SessionId>,
  queue: QueueResumePrompt,
  options: ResumeTreeOptions,
): Promise<SubagentResumeReport> {
  const agents = ctx.get('agents')
  if (agents?.get(root.id) !== root) {
    throw new SubagentError(`resuming descendants of "${root.id}" requires the exact live Agent`, 'UNAUTHORIZED')
  }
  const query = ctx.get('sessionQuery')
  if (query === undefined) {
    throw new SubagentError(
      'resuming subagents requires the sessionQuery service (load @deepseek-ai/dsh-session-query)',
      'SUBAGENT_CONTROL_QUERY_UNAVAILABLE',
    )
  }
  const signal = options.signal ?? new AbortController().signal
  const resumed: SessionId[] = []
  const skipped: { id: SessionId; reason: ResumeSkipReason }[] = []
  const failed: { id: SessionId; message: string }[] = []
  for (const entry of await listDescendants(ctx, root.id, signal)) {
    if (entry.kind !== 'child' || entry.mode !== 'continuable') continue
    if (signal.aborted) break
    const { id } = entry
    if (inFlight.has(id)) {
      skipped.push({ id, reason: 'in-flight' })
      continue
    }
    if (agents.get(id)?.status === 'running') {
      skipped.push({ id, reason: 'running' })
      continue
    }
    let verdict: ChildTurnVerdict
    try {
      using observation = await query.observeSession(id, { signal, projectionMode: 'none' })
      verdict = classifyChildTurns(observation.events.slice(observation.inheritedEventCount))
    } catch (error: unknown) {
      failed.push({ id, message: error instanceof Error ? error.message : String(error) })
      continue
    }
    if (verdict.kind === 'settled') {
      skipped.push({ id, reason: verdict.reason })
      continue
    }
    if (options.scope === 'host-stop' && !HOST_STOP_CAUSES.has(verdict.cause)) {
      skipped.push({ id, reason: 'not-host-stop' })
      continue
    }
    if (options.maxAgeMs !== undefined && Date.now() - verdict.since > options.maxAgeMs) {
      skipped.push({ id, reason: 'too-old' })
      continue
    }
    const parent = agents.get(entry.parentId)
    if (parent === undefined) {
      skipped.push({ id, reason: 'parent-not-live' })
      continue
    }
    inFlight.add(id)
    try {
      await queue(parent, id, [{ type: 'text', text: RESUME_CONTINUATION_TEXT }], { kind: 'user' }, signal)
      resumed.push(id)
    } catch (error: unknown) {
      failed.push({ id, message: error instanceof Error ? error.message : String(error) })
    } finally {
      inFlight.delete(id)
    }
  }
  return { resumed, skipped, failed }
}
