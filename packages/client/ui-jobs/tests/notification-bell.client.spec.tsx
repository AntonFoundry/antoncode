// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { NotificationBell } from '../src/client/NotificationBell.tsx'
import { en } from '../src/client/locales.ts'

vi.mock('@deepseek-ai/dsh-client-ui-layout/client', () => ({ deliverBackgroundNotification: vi.fn() }))

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks() })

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
})
