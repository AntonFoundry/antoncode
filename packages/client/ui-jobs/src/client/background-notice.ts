/** Browser delivery for live bell notices; the inbox remains the source of truth. */

const CLAIMS_KEY = 'dsh.bell.notification-claims.v1'
const LOCK_NAME = 'dsh.bell.notification-claims.v1'
const MAX_CLAIMS = 512

/** A live eligible notice with locale-owned, privacy-safe system notification copy. */
export interface BackgroundNotification {
  readonly id: string
  readonly delivery: 'browser' | 'native'
  readonly title: string
  readonly body: string
  /** Explicit user opt-in, independent of the browser's permission state. */
  readonly optedIn: boolean
}

/**
 * Show an eligible live notice once across same-origin tabs when the page is backgrounded.
 * Storage or Web Locks failures suppress delivery rather than risking duplicate banners.
 * @param notice - Stable inbox identity, delivery owner, privacy-safe copy, and user preference.
 * @returns Whether this call submitted a browser notification.
 */
export async function deliverBackgroundNotification(notice: BackgroundNotification): Promise<boolean> {
  if (notice.delivery !== 'browser' || !notice.optedIn || !notice.id
    || typeof Notification === 'undefined' || Notification.permission !== 'granted'
    || typeof navigator === 'undefined' || !navigator.locks
    || typeof document === 'undefined' || (document.visibilityState === 'visible' && document.hasFocus())) return false
  try {
    return await navigator.locks.request(LOCK_NAME, () => {
      if (Notification.permission !== 'granted'
        || (document.visibilityState === 'visible' && document.hasFocus())) return false
      const raw = localStorage.getItem(CLAIMS_KEY)
      const parsed: unknown = raw === null ? [] : JSON.parse(raw)
      if (!Array.isArray(parsed) || !parsed.every(item => typeof item === 'string')) return false
      const claims: string[] = parsed
      if (claims.includes(notice.id)) return false
      localStorage.setItem(CLAIMS_KEY, JSON.stringify([...claims, notice.id].slice(-MAX_CLAIMS)))
      const notification = new Notification(notice.title, { body: notice.body, tag: `dsh-bell-${notice.id}` })
      notification.onclick = () => { window.focus(); notification.close() }
      return true
    })
  } catch (error) {
    // Notification, storage, and lock failures must not interrupt the inbox.
    console.warn('Background notification delivery failed', error)
    return false
  }
}
