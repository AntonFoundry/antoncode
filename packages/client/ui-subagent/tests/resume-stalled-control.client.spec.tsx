// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import type { SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SubagentCatalogEntry, SubagentResumeStalledReceipt } from '@deepseek-ai/dsh-subagent/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { ResumeStalledControl, type ResumeStalledControlProps, type ResumeStalledResult } from '../src/client/ResumeStalledControl.tsx'
import { stalledChildCount } from '../src/client/stalled-children.ts'
import { en, zh } from '../src/client/locales.ts'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

const PARENT = 'parent' as SessionId
const t: ResumeStalledControlProps['t'] = makeTranslate(en)

const receipt = (over: Partial<SubagentResumeStalledReceipt> = {}): ResumeStalledResult => ({
  ok: true,
  value: { resumed: [], skipped: [], failed: [], ...over },
})

/** Resolve a request the test completes by hand, to observe the in-flight state. */
function deferred(): { promise: Promise<ResumeStalledResult>; settle: (result: ResumeStalledResult) => void } {
  const { promise, resolve } = Promise.withResolvers<ResumeStalledResult>()
  return { promise, settle: resolve }
}

describe('ResumeStalledControl', () => {
  it('renders nothing while no child is stalled', () => {
    const { container } = render(<ResumeStalledControl sessionId={PARENT} count={0} resumeStalled={vi.fn()} t={t} />)
    expect(container.textContent).toBe('')
  })

  it.each([
    [1, 'Resume 1 stalled subagent'],
    [3, 'Resume 3 stalled subagents'],
  ])('offers to resume %i stalled children', (count, label) => {
    render(<ResumeStalledControl sessionId={PARENT} count={count} resumeStalled={vi.fn()} t={t} />)
    expect(screen.getByRole('button', { name: label })).toBeTruthy()
  })

  it('sends the session id, blocks a same-render double press, and reports the outcome', async () => {
    const call = deferred()
    const resumeStalled = vi.fn(() => call.promise)
    render(<ResumeStalledControl sessionId={PARENT} count={2} resumeStalled={resumeStalled} t={t} />)

    // Both clicks land before React re-renders the disabled state: only the ref guard stops the second.
    const button = screen.getByRole('button')
    act(() => { button.click(); button.click() })

    const pending = screen.getByRole('button', { name: 'Resuming…' })
    expect(pending.hasAttribute('disabled')).toBe(true)
    expect(resumeStalled).toHaveBeenCalledTimes(1)
    expect(resumeStalled).toHaveBeenCalledWith(PARENT)

    await act(async () => { call.settle(receipt({ resumed: ['a' as SessionId, 'b' as SessionId] })) })

    expect(screen.getByRole('status').textContent).toBe('Resumed 2 subagents')
    expect(screen.getByRole('button', { name: 'Resume 2 stalled subagents' }).hasAttribute('disabled')).toBe(false)
  })

  it('uses the singular for one resumed child', async () => {
    render(<ResumeStalledControl sessionId={PARENT} count={1} resumeStalled={() => Promise.resolve(receipt({ resumed: ['a' as SessionId] }))} t={t} />)
    fireEvent.click(screen.getByRole('button'))
    expect((await screen.findByRole('status')).textContent).toBe('Resumed 1 subagent')
  })

  it('says so when the Host found nothing it may resume', async () => {
    const skipped = [{ id: 'a' as SessionId, reason: 'user-stopped' }]
    render(<ResumeStalledControl sessionId={PARENT} count={1} resumeStalled={() => Promise.resolve(receipt({ skipped }))} t={t} />)
    fireEvent.click(screen.getByRole('button'))
    expect((await screen.findByRole('status')).textContent)
      .toBe('Nothing to resume: the others finished or were stopped on purpose')
  })

  it('reports children that could not be resumed alongside those that were', async () => {
    const result = receipt({ resumed: ['a' as SessionId], failed: [{ id: 'b' as SessionId, message: 'inbox closed' }] })
    render(<ResumeStalledControl sessionId={PARENT} count={2} resumeStalled={() => Promise.resolve(result)} t={t} />)
    fireEvent.click(screen.getByRole('button'))
    expect((await screen.findByRole('status')).textContent).toBe('Resumed 1 subagent · 1 could not be resumed')
  })

  it('reports only the failures when nothing could be resumed', async () => {
    const result = receipt({ failed: [{ id: 'b' as SessionId, message: 'inbox closed' }] })
    render(<ResumeStalledControl sessionId={PARENT} count={1} resumeStalled={() => Promise.resolve(result)} t={t} />)
    fireEvent.click(screen.getByRole('button'))
    expect((await screen.findByRole('status')).textContent).toBe('1 could not be resumed')
  })

  it('keeps the pending button when the children start running before the Host answers', async () => {
    const call = deferred()
    const props = { sessionId: PARENT, resumeStalled: () => call.promise, t }
    const view = render(<ResumeStalledControl {...props} count={1} />)
    fireEvent.click(screen.getByRole('button'))

    view.rerender(<ResumeStalledControl {...props} count={0} />)

    expect(screen.getByRole('button', { name: 'Resuming…' }).hasAttribute('disabled')).toBe(true)
    await act(async () => { call.settle(receipt({ resumed: ['a' as SessionId] })) })
    expect(screen.queryByRole('button')).toBeNull()
    expect(screen.getByRole('status').textContent).toBe('Resumed 1 subagent')
  })

  it('reports a failed request with the Host message', async () => {
    const failure: ResumeStalledResult = { ok: false, error: { code: 'subagent/parent-unavailable', message: 'session is not live' } }
    render(<ResumeStalledControl sessionId={PARENT} count={1} resumeStalled={() => Promise.resolve(failure)} t={t} />)
    fireEvent.click(screen.getByRole('button'))
    expect((await screen.findByRole('status')).textContent).toBe('Could not resume subagents: session is not live')
  })

  it('keeps the outcome after the children start running, then lets it go', async () => {
    vi.useFakeTimers()
    const props = { sessionId: PARENT, resumeStalled: () => Promise.resolve(receipt({ resumed: ['a' as SessionId] })), t }
    const view = render(<ResumeStalledControl {...props} count={1} />)
    fireEvent.click(screen.getByRole('button'))
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })

    view.rerender(<ResumeStalledControl {...props} count={0} />)
    expect(screen.queryByRole('button')).toBeNull()
    expect(screen.getByRole('status').textContent).toBe('Resumed 1 subagent')

    act(() => { vi.advanceTimersByTime(8_000) })
    expect(view.container.textContent).toBe('')
  })

  it('starts a fresh outcome window on each press', async () => {
    vi.useFakeTimers()
    render(<ResumeStalledControl sessionId={PARENT} count={1} resumeStalled={() => Promise.resolve(receipt({ resumed: ['a' as SessionId] }))} t={t} />)
    fireEvent.click(screen.getByRole('button'))
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
    fireEvent.click(screen.getByRole('button'))
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
    expect(screen.getByRole('status')).toBeTruthy()
    act(() => { vi.advanceTimersByTime(3_000) })
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('drops its pending outcome timer on unmount', async () => {
    vi.useFakeTimers()
    const view = render(<ResumeStalledControl sessionId={PARENT} count={1} resumeStalled={() => Promise.resolve(receipt())} t={t} />)
    fireEvent.click(screen.getByRole('button'))
    await act(async () => { await vi.advanceTimersByTimeAsync(0) })
    view.unmount()
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('resume copy', () => {
  it('is localized: the Chinese dictionary answers with its own words', () => {
    const zhT: ResumeStalledControlProps['t'] = makeTranslate(zh)
    render(<ResumeStalledControl sessionId={PARENT} count={2} resumeStalled={vi.fn()} t={zhT} />)
    expect(screen.getByRole('button', { name: '恢复 2 个停滞的子智能体' })).toBeTruthy()
  })
})

describe('stalledChildCount', () => {
  const entry = (id: string, over: Partial<SubagentCatalogEntry> = {}): SubagentCatalogEntry =>
    ({ id: id as SessionId, createdAt: 1, mode: 'continuable', label: id, ...over })
  const summaries = (values: Record<string, NonNullable<SessionSummary['projectionValues']>>): Record<SessionId, SessionSummary> =>
    Object.fromEntries(Object.entries(values).map(([id, projectionValues]) => [id, {
      id: id as SessionId, displayTitle: id, running: false, blank: false, retainedBy: {}, updatedAt: 1, projectionValues,
    }]))
  const never = (): boolean => false

  it.each([
    ['a failed last turn', { subagentOutcome: { stopReason: 'error', seq: 1 } }],
    ['an output-token ceiling', { subagentOutcome: { stopReason: 'max-tokens', seq: 1 } }],
    ['a turn that never closed', { subagentTiming: { settledMs: 0, active: { since: 1, through: 2 } } }],
  ])('counts a quiet continuable child with %s', (_name, values) => {
    expect(stalledChildCount([entry('c')], summaries({ c: values }), never)).toBe(1)
  })

  it.each([
    ['finished', { subagentOutcome: { stopReason: 'completed', seq: 1 } }],
    ['stopped (a user stop folds to aborted, so it is not offered)', { subagentOutcome: { stopReason: 'aborted', seq: 1 } }],
    ['refused', { subagentOutcome: { stopReason: 'refusal', seq: 1 } }],
    ['never started', {}],
  ])('does not count a child that %s', (_name, values) => {
    expect(stalledChildCount([entry('c')], summaries({ c: values }), never)).toBe(0)
  })

  it('does not count what cannot be resumed from here', () => {
    const failed = { subagentOutcome: { stopReason: 'error', seq: 1 } }
    const all = summaries({ run: failed, one: failed, ext: failed, gone: failed })
    const entries = [
      entry('run'),
      entry('one', { mode: 'one-shot' }),
      entry('ext', { mode: 'external' }),
      entry('gone', { dismissed: true }),
      entry('unknown-summary'),
    ]
    expect(stalledChildCount(entries, all, id => id === 'run')).toBe(0)
  })

  it('adds up every stalled child', () => {
    const failed = { subagentOutcome: { stopReason: 'error', seq: 1 } }
    expect(stalledChildCount([entry('a'), entry('b'), entry('c')], summaries({ a: failed, b: failed, c: {} }), never)).toBe(2)
  })
})
