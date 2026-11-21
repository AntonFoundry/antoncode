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
    const since = lastTurnStart(events, index, event.time)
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

/** Time the turn closed at `end` began, falling back to the closing event's own time. */
function lastTurnStart(events: readonly SessionEvent[], end: number, endTime: number): number {
  for (let index = end - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type === 'turn/start') return event.time
  }
  return endTime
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
  /**
   * Attempt and elapsed-time budget of automatic restart recovery; honored only
   * with scope `host-stop`. With this budget a pass also refuses children whose
   * stalled turn holds a tool call without a recorded result.
   */
  readonly restartBudget?: RestartRecoveryBudget
  /** Cancellation checked between children and while reading catalogs. */
  readonly signal?: AbortSignal
}

/** Why a child was not resumed by this pass. */
export type ResumeSkipReason =
  | SettledReason
  | 'running'
  | 'not-host-stop'
  | 'too-old'
  | 'parent-not-live'
  /** The host-stop chain already spent `maxAttempts`. */
  | 'attempts-exhausted'
  /** The host-stop chain began more than `maxElapsedMs` ago. */
  | 'budget-elapsed'
  /** The stalled turn started a tool call whose outcome was never recorded. */
  | 'unknown-tool-outcome'

/**
 * Budget of automatic restart recovery, evaluated against the child's durable
 * log only, so it carries across any number of host restarts.
 *
 * The host-stop chain is the trailing run of turns that ended open,
 * `interrupted`, or `aborted` by disposal. Attempts spent are one per chain
 * turn plus one per `llm/retry` or `llm/failover-attempt` event inside those
 * turns; a pass resumes only while attempts spent stay below `maxAttempts`.
 * Elapsed time is wall-clock time from the first chain turn's `turn/start` to
 * the pass, so host downtime counts against `maxElapsedMs`.
 */
export interface RestartRecoveryBudget {
  /** Attempts the whole chain may spend, counting the attempt this pass would start. */
  readonly maxAttempts: number
  /** Milliseconds after the chain began past which recovery stops. */
  readonly maxElapsedMs: number
}

/** Outcome of checking one stalled child against a {@link RestartRecoveryBudget}. */
export type RestartRecoveryVerdict =
  | { readonly kind: 'resume'; readonly attemptsSpent: number; readonly elapsedMs: number }
  | {
    readonly kind: 'refuse'
    readonly reason: 'attempts-exhausted' | 'budget-elapsed' | 'unknown-tool-outcome'
    readonly attemptsSpent: number
    readonly elapsedMs: number
    /** Tool names whose call has no recorded result; empty unless `unknown-tool-outcome`. */
    readonly unknownTools: readonly string[]
  }

const RETRY_ATTEMPT_EVENTS: ReadonlySet<string> = new Set(['llm/retry', 'llm/failover-attempt'])

/** Whether a closed turn's ending is one a stopped host produces. */
function hostStopEnding(event: SessionEvent & { type: 'turn/end' }): boolean {
  const reason = event.data.reason
  return reason.kind === 'interrupted' || (reason.kind === 'aborted' && reason.reason.kind === 'disposed')
}

/**
 * Check a host-stopped child against the restart recovery budget.
 * @param events - the child's own event suffix, oldest first, whose last turn is host-stopped.
 * @param budget - attempt and elapsed-time limits.
 * @param now - pass time in epoch milliseconds.
 * @returns `resume`, or `refuse` with the limit or unknown tool outcome that stops recovery.
 */
export function assessRestartRecovery(
  events: readonly SessionEvent[],
  budget: RestartRecoveryBudget,
  now: number,
): RestartRecoveryVerdict {
  let attemptsSpent = 0
  let chainStart = now
  let lastTurn = true
  const pending = new Map<string, string>()
  let index = events.length - 1
  // The trailing turn is open (no turn/end) or host-stopped; walk turn by turn.
  while (index >= 0) {
    const tail = events[index]
    if (tail?.type === 'turn/end' && !hostStopEnding(tail)) break
    let turnStart = -1
    for (let cursor = tail?.type === 'turn/end' ? index - 1 : index; cursor >= 0; cursor -= 1) {
      const event = events[cursor]
      if (event === undefined) continue
      if (event.type === 'turn/start') { turnStart = cursor; break }
      if (event.type === 'turn/end') break
      if (RETRY_ATTEMPT_EVENTS.has(event.type)) attemptsSpent += 1
      if (lastTurn && event.type === 'tool/result') pending.set(event.data.message.toolCallId, '')
      if (lastTurn && event.type === 'tool/call' && !pending.has(event.data.callId)) pending.set(event.data.callId, event.data.name)
    }
    if (turnStart < 0) break
    attemptsSpent += 1
    chainStart = events[turnStart]?.time ?? chainStart
    lastTurn = false
    index = turnStart - 1
  }
  const elapsedMs = Math.max(0, now - chainStart)
  const unknownTools = [...pending.values()].filter(name => name !== '')
  if (unknownTools.length > 0) return { kind: 'refuse', reason: 'unknown-tool-outcome', attemptsSpent, elapsedMs, unknownTools }
  if (attemptsSpent >= budget.maxAttempts) return { kind: 'refuse', reason: 'attempts-exhausted', attemptsSpent, elapsedMs, unknownTools }
  if (elapsedMs > budget.maxElapsedMs) return { kind: 'refuse', reason: 'budget-elapsed', attemptsSpent, elapsedMs, unknownTools }
  return { kind: 'resume', attemptsSpent, elapsedMs }
}

/** What one resume pass did. */
export interface SubagentResumeReport {
  /** Children that accepted the continuation message, in catalog pre-order. */
  readonly resumed: readonly SessionId[]
  /** Children left alone, with the reason. */
  readonly skipped: readonly { readonly id: SessionId; readonly reason: ResumeSkipReason }[]
  /** Children whose delivery failed; the pass continues past each failure. */
  readonly failed: readonly { readonly id: SessionId; readonly message: string }[]
  /** Children restart recovery refused because a tool call's outcome is unknown; each needs a human decision. */
  readonly unknownToolOutcomes: readonly { readonly id: SessionId; readonly tools: readonly string[] }[]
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
 * finished, or deliberately stopped are skipped, which makes the operation
 * idempotent; callers serialize passes so a second pass reads the first's
 * effects. One child's failure never blocks the others.
 * @param ctx - context carrying agents, sessions, and session query.
 * @param root - exact live Agent whose descendants are revived.
 * @param queue - delivery of the host-authored continuation message.
 * @param options - scope, age limit, and cancellation.
 * @returns the resumed, skipped, and failed children.
 * @throws {@link SubagentError} when `root` is stale or descendant discovery is unavailable.
 */
export async function resumeStalledDescendants(
  ctx: Context,
  root: Agent,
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
  const unknownToolOutcomes: { id: SessionId; tools: readonly string[] }[] = []
  for (const entry of await listDescendants(ctx, root.id, signal)) {
    if (entry.kind !== 'child' || entry.mode !== 'continuable') continue
    if (signal.aborted) break
    const { id } = entry
    if (agents.get(id)?.status === 'running') {
      skipped.push({ id, reason: 'running' })
      continue
    }
    let verdict: ChildTurnVerdict
    let ownEvents: readonly SessionEvent[]
    try {
      using observation = await query.observeSession(id, { signal, projectionMode: 'none' })
      ownEvents = observation.events.slice(observation.inheritedEventCount)
      verdict = classifyChildTurns(ownEvents)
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
    if (options.scope === 'host-stop' && options.restartBudget !== undefined) {
      const budget = assessRestartRecovery(ownEvents, options.restartBudget, Date.now())
      if (budget.kind === 'refuse') {
        skipped.push({ id, reason: budget.reason })
        if (budget.reason === 'unknown-tool-outcome') unknownToolOutcomes.push({ id, tools: budget.unknownTools })
        continue
      }
    }
    const parent = agents.get(entry.parentId)
    if (parent === undefined) {
      skipped.push({ id, reason: 'parent-not-live' })
      continue
    }
    try {
      await queue(parent, id, [{ type: 'text', text: RESUME_CONTINUATION_TEXT }], { kind: 'user' }, signal)
      resumed.push(id)
    } catch (error: unknown) {
      failed.push({ id, message: error instanceof Error ? error.message : String(error) })
    }
  }
  return { resumed, skipped, failed, unknownToolOutcomes }
}
