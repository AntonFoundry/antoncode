// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { NotificationBell } from '../src/client/NotificationBell.tsx'
import { en } from '../src/client/locales.ts'

const bellProps = { t: makeTranslate(en), describeSession: () => undefined, openSession: vi.fn() }

afterEach(() => { cleanup(); localStorage.clear(); vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers() })

describe('notification bell', () => {
  it('loads owner notices and marks unread entries on request', async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ notifications: [{ id: 'n1', title: 'Finished', body: 'Done', delivery: 'native', createdAt: 1, read: false }] })).mockResolvedValueOnce(Response.json({ ok: true }))
    vi.stubGlobal('fetch', fetcher)
    render(<NotificationBell {...bellProps} />)
    await waitFor(() => expect(screen.getByText('1')).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: 'Notifications' }))
    expect(screen.getByText('Finished')).toBeTruthy()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Mark all read' })) })
    expect(fetcher.mock.calls[1]?.[1]?.body).toBe(JSON.stringify({ action: 'read', ids: ['n1'] }))
    expect(screen.queryByText('1')).toBeNull()
  })
  it('shows failures rather than presenting an empty inbox as success', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('', { status: 403 })))
    render(<NotificationBell {...bellProps} />)
    fireEvent.click(screen.getByRole('button', { name: 'Notifications' }))
    expect((await screen.findByRole('alert')).textContent).toContain('Notifications unavailable')
  })
  it('renders localized job outcomes and preserves explicit text', async () => {
    const notices = ['job-completed', 'job-failed', 'job-killed'].map((kind, index) => ({
      id: kind, kind, title: '', body: '', delivery: 'native', createdAt: index, read: false,
    }))
    notices.push({ id: 'custom', kind: 'job-completed', title: 'Custom', body: 'Details', delivery: 'native', createdAt: 5, read: false })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ notifications: notices })))
    render(<NotificationBell {...bellProps} />)
    await waitFor(() => expect(screen.getByText('4')).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: 'Notifications' }))
    expect(screen.getAllByText('Background job completed')).toHaveLength(2)
    expect(screen.getByText('Background job failed')).toBeTruthy()
    expect(screen.getByText('Background job stopped')).toBeTruthy()
    expect(screen.getByText('Custom')).toBeTruthy()
    expect(screen.getByText('Details')).toBeTruthy()
  })
  it('discards a stale poll that finishes after mark read', async () => {
    vi.useFakeTimers()
    const notice = { id: 'n', title: 'Finished', body: 'Done', delivery: 'native', createdAt: 1, read: false }
    let resolvePoll!: (response: Response) => void
    const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ notifications: [notice] }))
      .mockImplementationOnce(() => new Promise<Response>((resolve) => { resolvePoll = resolve }))
      .mockResolvedValueOnce(Response.json({ ok: true }))
    vi.stubGlobal('fetch', fetcher)
    render(<NotificationBell {...bellProps} />)
    await act(async () => {})
    fireEvent.click(screen.getByRole('button', { name: 'Notifications' }))
    await act(async () => { vi.advanceTimersByTime(3000) })
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Mark all read' })) })
    await act(async () => { resolvePoll(Response.json({ notifications: [notice] })) })
    expect(screen.queryByText('1')).toBeNull()
  })
  it('keeps the inbox available when browser storage is denied', async () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('denied') })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ notifications: [{
      id: 'n', title: 'Available', body: '', delivery: 'browser', createdAt: 1, read: false,
    }] })))
    render(<NotificationBell {...bellProps} />)
    await waitFor(() => expect(screen.getByText('1')).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: 'Notifications' }))
    expect(screen.getByText('Available')).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('shows workspace and job details and dismisses only the selected card', async () => {
    const notices = [
      { id: 'one', title: 'Run tests', body: 'Exit code 1', kind: 'job-failed',
        sessionId: 'test-session', delivery: 'browser', createdAt: 2, read: false },
      { id: 'two', title: 'Build complete', body: '', delivery: 'native', createdAt: 1, read: false },
    ]
    const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ notifications: notices }))
      .mockResolvedValueOnce(Response.json({ ok: true }))
    vi.stubGlobal('fetch', fetcher)
    render(<NotificationBell {...bellProps} describeSession={() => ({ title: 'Build checks', workspace: 'Anton' })} />)
    fireEvent.click(screen.getByRole('button', { name: 'Notifications' }))
    await screen.findByText('Run tests')
    expect(screen.getByText('Anton · Build checks')).toBeTruthy()
    expect(screen.getByText('Exit code 1')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Open session' })).toBeTruthy()
    await act(async () => { fireEvent.click(screen.getAllByRole('button', { name: 'Dismiss notification' })[0]!) })
    expect(screen.queryByText('Run tests')).toBeNull()
    expect(screen.getByText('Build complete')).toBeTruthy()
    expect(fetcher.mock.calls[1]?.[1]?.body).toBe(JSON.stringify({ action: 'dismiss', ids: ['one'] }))
  })

  it('uses the macOS preference inside the Anton window', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ notifications: [] })))
    const setEnabled = vi.fn().mockResolvedValueOnce('on').mockResolvedValueOnce('off')
    const setInboxVisible = vi.fn().mockResolvedValue(undefined)
    vi.stubGlobal('dshDesktop', { notifications: { status: async () => 'off', setEnabled, setInboxVisible } })
    render(<NotificationBell {...bellProps} />)
    const trigger = screen.getByRole('button', { name: 'Notifications' })
    fireEvent.click(trigger)
    const enable = await screen.findByRole('button', { name: 'Enable desktop notifications' })
    await waitFor(() => expect((enable as HTMLButtonElement).disabled).toBe(false))
    expect(screen.queryByRole('button', { name: 'Enable browser notifications' })).toBeNull()
    await act(async () => { fireEvent.click(enable) })
    const disable = screen.getByRole('button', { name: 'Disable desktop notifications' })
    await act(async () => { fireEvent.click(disable) })
    expect(setEnabled.mock.calls).toEqual([[true], [false]])
    fireEvent.keyDown(trigger, { key: 'Escape' })
    expect(setInboxVisible.mock.calls).toEqual([[true], [false]])
  })

})
