/**
 * One header control that revives every stalled subagent of a session, in place
 * of sending `continue` to each child. It is offered only while the session
 * has stalled children, answers with what the Host did, and never starts a
 * second request while one is in flight.
 */

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import type { SubagentResumeStalledReceipt } from '@deepseek-ai/dsh-subagent/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { IconPlayOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { NS } from './locales.ts'
import css from './ResumeStalledControl.module.css'

/** Settled outcome of one resume request, as the Remote answers it. */
export type ResumeStalledResult =
  | { readonly ok: true; readonly value: SubagentResumeStalledReceipt }
  | { readonly ok: false; readonly error: { readonly code: string; readonly message: string } }

/** How long the outcome stays visible after a press. */
const OUTCOME_VISIBLE_MS = 8_000

/** Props of the control. */
export interface ResumeStalledControlProps {
  /** Session whose descendants are revived. */
  readonly sessionId: SessionId
  /** Stalled direct children the Client can see; zero hides the button. */
  readonly count: number
  /** Ask the Host to revive the session's stalled descendants. */
  readonly resumeStalled: (sessionId: SessionId) => Promise<ResumeStalledResult>
  /** Subagent namespace translator. */
  readonly t: TranslateNS<typeof NS>
}

/** Describe what the Host did in one line. */
function outcomeText(receipt: SubagentResumeStalledReceipt, t: TranslateNS<typeof NS>): string {
  const resumed = receipt.resumed.length
  const failed = receipt.failed.length
  if (resumed === 0 && failed === 0) return t('resume.none')
  const parts = [
    ...resumed > 0 ? [t(resumed === 1 ? 'resume.done.one' : 'resume.done.other', { count: resumed })] : [],
    ...failed > 0 ? [t('resume.failed', { count: failed })] : [],
  ]
  return parts.join(' · ')
}

/**
 * Render the resume button while children are stalled, and the outcome of the
 * last press for a few seconds afterwards.
 * @param props - session, stalled count, the Host verb, and the translator.
 * @returns the control, or null when there is nothing to show.
 */
export function ResumeStalledControl({ sessionId, count, resumeStalled, t }: ResumeStalledControlProps): ReactNode {
  const [pending, setPending] = useState(false)
  const [outcome, setOutcome] = useState<{ readonly failed: boolean; readonly text: string }>()
  // The ref closes the same-render window so a double click cannot send two requests.
  const pendingRef = useRef(false)
  const clearTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  useEffect(() => () => { clearTimeout(clearTimer.current) }, [])

  const press = useCallback(async (): Promise<void> => {
    if (pendingRef.current) return
    pendingRef.current = true
    setPending(true)
    setOutcome(undefined)
    clearTimeout(clearTimer.current)
    const result = await resumeStalled(sessionId)
    pendingRef.current = false
    setPending(false)
    setOutcome(result.ok
      ? { failed: result.value.failed.length > 0, text: outcomeText(result.value, t) }
      : { failed: true, text: t('resume.error', { message: result.error.message }) })
    clearTimer.current = setTimeout(() => { setOutcome(undefined) }, OUTCOME_VISIBLE_MS)
  }, [resumeStalled, sessionId, t])

  if (count === 0 && outcome === undefined && !pending) return null
  return (
    <span className={css.root}>
      {(count > 0 || pending) && (
        <button
          type="button"
          className={css.button}
          disabled={pending}
          onClick={() => { void press() }}
        >
          <IconPlayOutlineRegular size={14} />
          {pending ? t('resume.pending') : t(count === 1 ? 'resume.one' : 'resume.other', { count })}
        </button>
      )}
      {outcome !== undefined && (
        <span className={outcome.failed ? `${css.outcome} ${css.outcomeFailed}` : css.outcome} role="status">
          {outcome.text}
        </span>
      )}
    </span>
  )
}
