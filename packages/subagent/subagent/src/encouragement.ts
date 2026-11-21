/**
 * Orchestrator-only guidance for acknowledging delegated work, and the scrub
 * that keeps it out of every child's inherited history.
 *
 * A child must never read an instruction that tells its parent to praise it:
 * scripted praise is not praise. The text therefore lives in exactly one
 * place — the delegating (depth zero) agent's system prompt — and this module
 * owns both sides of that rule: the text, and its removal from fork seeds.
 *
 * @module @deepseek-ai/dsh-subagent/encouragement
 */

import type { SessionEvent } from '@deepseek-ai/dsh-session'

/**
 * System-prompt guidance shown only to a top-level delegating agent. Plain
 * prose with no `{{variable}}` references, so the rendered prompt contains it
 * verbatim and {@link scrubOrchestratorGuidance} can remove it by exact match.
 */
export const ORCHESTRATOR_ENCOURAGEMENT_GUIDANCE
  = 'Acknowledge good delegated work. When a subagent returns a result that is genuinely good, send that '
    + 'child a short, sincere message with `send_message` that says specifically what it did well, for '
    + 'example "Great job — the root-cause trace was exactly what I needed." Do this intermittently, only '
    + 'when the work earns it: not on every result, never as a formality, and never praise you do not mean. '
    + 'When a result is weak or wrong, say so honestly and constructively instead, naming what fell short. '
    + 'The child should learn from you how well it did. Because a message wakes a finished child for a '
    + 'turn, fold the acknowledgement into the next piece of real work you send it when you can, and '
    + 'otherwise keep it brief.'

/** Remove the guidance (and the section separator before it) from one rendered text. */
function withoutGuidance(text: string): string {
  return text
    .replaceAll(`\n\n${ORCHESTRATOR_ENCOURAGEMENT_GUIDANCE}`, '')
    .replaceAll(ORCHESTRATOR_ENCOURAGEMENT_GUIDANCE, '')
}

/**
 * Copy a parent-log prefix with the orchestrator guidance removed from every
 * rendered system prompt it contains. A forked child is seeded with its
 * parent's `system/message` events; without this scrub a route that reads an
 * earlier system node would still show the child the parent's guidance.
 * Events that do not contain the guidance are returned by identity.
 * @param events - the completed-turn prefix of the parent's log.
 * @returns the same events, with the guidance text removed where it occurs.
 */
export function scrubOrchestratorGuidance(events: readonly SessionEvent[]): SessionEvent[] {
  return events.map((event) => {
    if (event.type !== 'system/message') return event
    const { message } = event.data
    let changed = false
    const content = message.content.map((block) => {
      if (block.type !== 'text') return block
      const text = withoutGuidance(block.text)
      if (text === block.text) return block
      changed = true
      return { ...block, text }
    })
    return changed ? { ...event, data: { ...event.data, message: { ...message, content } } } : event
  })
}
