// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { NotificationBell } from '../src/client/NotificationBell.tsx'
import { en } from '../src/client/locales.ts'

vi.mock('@deepseek-ai/dsh-client-ui-layout/client', () => ({ deliverBackgroundNotification: vi.fn() }))

afterEach(() => { cleanup(); localStorage.clear(); vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers() })

describe('notification bell', () => {
  it('loads owner notices and marks unread entries on request', async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ notifications: [{ id: 'n1', title: 'Finished', body: 'Done', delivery: 'native', createdAt: 1, read: false }] })).mockResolvedValueOnce(Response.json({ ok: true }))
    vi.stubGlobal('fetch', fetcher)
    render(<NotificationBell t={makeTranslate(en)} />)
    await waitFor(() => expect(screen.getByText('1')).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: 'Notifications' }))
    expect(screen.getByText('Finished')).toBeTruthy()
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Mark all read' })) })
    expect(fetcher.mock.calls[1]?.[1]?.body).toBe(JSON.stringify({ ids: ['n1'] }))
    expect(screen.queryByText('1')).toBeNull()
  })
  it('shows failures rather than presenting an empty inbox as success', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('', { status: 403 })))
    render(<NotificationBell t={makeTranslate(en)} />)
    fireEvent.click(screen.getByRole('button', { name: 'Notifications' }))
    expect((await screen.findByRole('alert')).textContent).toContain('Notifications unavailable')
  })
  it('renders localized job outcomes and preserves explicit text', async () => {
    const notices = ['job-completed', 'job-failed', 'job-killed'].map((kind, index) => ({
      id: kind, kind, title: '', body: '', delivery: 'native', createdAt: index, read: false,
    }))
    notices.push({ id: 'custom', kind: 'job-completed', title: 'Custom', body: 'Details', delivery: 'native', createdAt: 5, read: false })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ notifications: notices })))
    render(<NotificationBell t={makeTranslate(en)} />)
    await waitFor(() => expect(screen.getByText('4')).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: 'Notifications' }))
    expect(screen.getByText('Background job completed')).toBeTruthy()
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
    render(<NotificationBell t={makeTranslate(en)} />)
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
    render(<NotificationBell t={makeTranslate(en)} />)
    await waitFor(() => expect(screen.getByText('1')).toBeTruthy())
    fireEvent.click(screen.getByRole('button', { name: 'Notifications' }))
    expect(screen.getByText('Available')).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })

})
