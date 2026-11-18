// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { deliverBackgroundNotification } from '../src/client/background-notifications.ts'

const notice = { id: 'event-1', delivery: 'browser' as const, title: 'Anton', body: 'New activity', optedIn: true }
const show = vi.fn()

function setup(permission: NotificationPermission = 'granted'): void {
  class FakeNotification {
    static permission = permission
    constructor(title: string, options?: NotificationOptions) { show(title, options) }
  }
  vi.stubGlobal('Notification', FakeNotification)
  Object.defineProperty(navigator, 'locks', { configurable: true, value: { request: (_name: string, callback: () => boolean) => Promise.resolve(callback()) } })
  vi.spyOn(document, 'hasFocus').mockReturnValue(false)
  localStorage.clear()
}

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); show.mockClear(); localStorage.clear() })

describe('background bell notifications', () => {
  it('delivers once across repeated calls with stable tag', async () => {
    setup()
    expect(await deliverBackgroundNotification(notice)).toBe(true)
    expect(await deliverBackgroundNotification(notice)).toBe(false)
    expect(show).toHaveBeenCalledOnce()
    expect(show).toHaveBeenCalledWith('Anton', { body: 'New activity', tag: 'dsh-bell-event-1' })
  })

  it('requires opt-in and granted permission and skips native delivery', async () => {
    setup('default')
    expect(await deliverBackgroundNotification(notice)).toBe(false)
    setup()
    expect(await deliverBackgroundNotification({ ...notice, optedIn: false })).toBe(false)
    expect(await deliverBackgroundNotification({ ...notice, delivery: 'native' })).toBe(false)
    expect(show).not.toHaveBeenCalled()
  })

  it('suppresses focused visible pages but allows hidden pages', async () => {
    setup()
    vi.spyOn(document, 'hasFocus').mockReturnValue(true)
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
    expect(await deliverBackgroundNotification(notice)).toBe(false)
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
    expect(await deliverBackgroundNotification(notice)).toBe(true)
    Reflect.deleteProperty(document, 'visibilityState')
  })

  it('fails closed without locks or with invalid claims', async () => {
    setup()
    Object.defineProperty(navigator, 'locks', { configurable: true, value: undefined })
    expect(await deliverBackgroundNotification(notice)).toBe(false)
    setup()
    localStorage.setItem('dsh.bell.notification-claims.v1', '{}')
    expect(await deliverBackgroundNotification(notice)).toBe(false)
    expect(show).not.toHaveBeenCalled()
  })
})
