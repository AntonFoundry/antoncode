import { useEffect, useRef, useState, type CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import {
  IconCloseOutlineMedium, MenuSurface, Tooltip, useAnchoredPosition, useDismissOnOutsidePointer,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { deliverBackgroundNotification } from './background-notice.ts'
import css from './NotificationBell.module.css'

const browserPreferenceKey = 'dsh.bell.browser-enabled'
const outcomeKeys = { 'job-completed': 'notice.completed', 'job-failed': 'notice.failed', 'job-killed': 'notice.killed' } as const
const timestampFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })

/** One owner-visible, process-local notification returned by the Host. */
export interface UserNotification {
  id: string
  title: string
  body: string
  delivery: 'native' | 'browser'
  createdAt: number
  read: boolean
  kind?: keyof typeof outcomeKeys
  sessionId?: SessionId
}

/** Session metadata and navigation supplied by the workspace UI. */
export interface NotificationBellInjected {
  describeSession: (id: SessionId) => { title: string; workspace?: string | undefined } | undefined
  openSession: (id: SessionId) => void
}

type NativePreference = 'off' | 'on' | 'denied' | 'unavailable'
interface NativeNotifications {
  status(): Promise<NativePreference>
  setEnabled(enabled: boolean): Promise<NativePreference>
  setInboxVisible(visible: boolean): Promise<void>
}

function isNotice(value: unknown): value is UserNotification {
  if (typeof value !== 'object' || value === null) return false
  const item = value as Record<string, unknown>
  return typeof item.id === 'string' && typeof item.title === 'string' && typeof item.body === 'string'
    && (item.delivery === 'native' || item.delivery === 'browser') && typeof item.createdAt === 'number'
    && Math.abs(item.createdAt) <= 8.64e15 && typeof item.read === 'boolean'
    && (item.sessionId === undefined || (typeof item.sessionId === 'string' && item.sessionId.length > 0))
    && (item.kind === undefined || (typeof item.kind === 'string' && Object.hasOwn(outcomeKeys, item.kind)))
}

function browserOptIn(): boolean {
  try { return localStorage.getItem(browserPreferenceKey) === 'true' } catch (_error) { return false }
}

/** Root-slot notification inbox; the Host owns records, read state and dismissal. */
export function NotificationBell({ t, describeSession, openSession }: PropsLocale<'job'> & NotificationBellInjected) {
  const native = (globalThis as typeof globalThis & { dshDesktop?: { notifications?: NativeNotifications } }).dshDesktop?.notifications
  const [items, setItems] = useState<UserNotification[]>([])
  const [open, setOpen] = useState(false)
  const [failed, setFailed] = useState(false)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [preferenceBusy, setPreferenceBusy] = useState(false)
  const [preference, setPreference] = useState<NativePreference | undefined>(() => native === undefined ? (browserOptIn() ? 'on' : 'off') : undefined)
  const root = useRef<HTMLDivElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const position = useAnchoredPosition({ open, anchorRef: root, panelRef: panel, align: 'end', gap: 5, margin: 12 })
  useDismissOnOutsidePointer(root, open, setOpen, panel)
  const known = useRef<Set<string> | undefined>(undefined)
  const inflight = useRef(false)
  const mounted = useRef(false)
  const mutating = useRef(false)
  const revision = useRef(0)

  useEffect(() => {
    if (!open) return
    const frame = requestAnimationFrame(() => { panel.current?.focus({ preventScroll: true }) })
    const dismiss = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      event.preventDefault()
      setOpen(false)
      trigger.current?.focus()
    }
    document.addEventListener('keydown', dismiss)
    return () => { cancelAnimationFrame(frame); document.removeEventListener('keydown', dismiss) }
  }, [open])

  useEffect(() => {
    if (!open || native === undefined) return
    let current = true
    const setInboxVisible = (visible: boolean) => {
      void native.setInboxVisible(visible).catch((error) => { console.warn('Anton could not update notification inbox visibility', error) })
    }
    setInboxVisible(true)
    void native.status().then(
      (value) => { if (current) setPreference(value) },
      () => { if (current) setPreference('unavailable') },
    )
    return () => { current = false; setInboxVisible(false) }
  }, [open, native])

  useEffect(() => {
    mounted.current = true
    const controller = new AbortController()
    const refresh = async () => {
      if (inflight.current || mutating.current) return
      inflight.current = true
      const startedAtRevision = revision.current
      try {
        const response = await fetch('api/user-notifications', { signal: controller.signal, cache: 'no-store' })
        if (!response.ok) throw new Error('Notification inbox unavailable')
        const data: unknown = await response.json()
        if (typeof data !== 'object' || data === null || !('notifications' in data) || !Array.isArray(data.notifications) || !data.notifications.every(isNotice)) throw new Error('Invalid notification inbox')
        if (controller.signal.aborted || mutating.current || startedAtRevision !== revision.current) return
        const notices: UserNotification[] = data.notifications
        if (native === undefined && known.current !== undefined && browserOptIn()) {
          for (const item of notices) {
            if (!known.current.has(item.id) && !item.read && item.delivery === 'browser') {
              void deliverBackgroundNotification({
                id: item.id, delivery: item.delivery, optedIn: true,
                title: item.kind === undefined ? t('notice.title') : t(outcomeKeys[item.kind]), body: t('notice.background'),
              })
            }
          }
        }
        known.current = new Set(notices.map(item => item.id))
        setItems(notices)
        setFailed(false)
      } catch (_error) {
        if (!controller.signal.aborted) setFailed(true)
      } finally { inflight.current = false; if (!controller.signal.aborted) setLoading(false) }
    }
    void refresh()
    const timer = setInterval(() => { void refresh() }, 3000)
    return () => { mounted.current = false; controller.abort(); clearInterval(timer) }
  }, [native, t])

  const mutate = async (action: 'read' | 'dismiss', ids: string[]) => {
    if (ids.length === 0 || mutating.current) return
    const restorePanelFocus = action === 'dismiss' && panel.current?.contains(document.activeElement)
    mutating.current = true
    revision.current += 1
    setBusy(true)
    try {
      const response = await fetch('api/user-notifications', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action, ids }),
      })
      if (!response.ok) throw new Error('Unable to update notifications')
      const result: unknown = await response.json()
      if (typeof result !== 'object' || result === null || !('ok' in result) || result.ok !== true) throw new Error('Invalid notification response')
      if (mounted.current) {
        const selected = new Set(ids)
        if (action === 'dismiss') {
          if (restorePanelFocus && (document.activeElement === document.body || panel.current?.contains(document.activeElement))) {
            panel.current?.focus()
          }
          setItems(previous => previous.filter(item => !selected.has(item.id)))
        } else {
          setItems(previous => previous.map(item => selected.has(item.id) ? { ...item, read: true } : item))
        }
        setFailed(false)
      }
    } catch (_error) { if (mounted.current) setFailed(true) } finally { mutating.current = false; if (mounted.current) setBusy(false) }
  }

  const togglePreference = async () => {
    const enable = preference !== 'on'
    setPreferenceBusy(true)
    try {
      if (native !== undefined) setPreference(await native.setEnabled(enable))
      else {
        if (enable && (typeof Notification === 'undefined' || await Notification.requestPermission() !== 'granted')) {
          setPreference('unavailable')
          return
        }
        localStorage.setItem(browserPreferenceKey, String(enable))
        setPreference(enable ? 'on' : 'off')
      }
    } catch (_error) { setPreference('unavailable') } finally { setPreferenceBusy(false) }
  }

  const unread = items.filter(item => !item.read)
  const preferenceLabel = native === undefined
    ? (preference === 'on' ? 'notice.disable' : 'notice.enable')
    : (preference === 'on' ? 'notice.desktopDisable' : 'notice.desktopEnable')
  const measure: CSSProperties = { visibility: 'hidden', left: 0, top: 0 }
  const close = () => { setOpen(false); trigger.current?.focus() }
  return <div ref={root} className={css.root}>
    <Tooltip label={t('notice.title')}><button ref={trigger} className={css.trigger} type="button" aria-label={t('notice.title')} aria-expanded={open}
      data-open={open || undefined} onClick={() => setOpen(value => !value)}>
      <svg width="18" height="18" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M8 2a4 4 0 0 0-4 4v3l-1.2 2.1a.5.5 0 0 0 .43.75h9.54a.5.5 0 0 0 .43-.75L12 9V6a4 4 0 0 0-4-4ZM6.5 12.5a1.5 1.5 0 0 0 3 0" stroke="currentColor" strokeWidth="1.5" /></svg>
      {unread.length > 0 && <span className={css.badge}>{unread.length > 99 ? '99+' : unread.length}</span>}
    </button></Tooltip>
    {open && createPortal(<MenuSurface ref={panel} tabIndex={-1} className={css.panel} style={position ?? measure}>
      <section aria-label={t('notice.title')}>
        <header className={css.heading}>
          <strong>{t('notice.title')}</strong>
          <div className={css.actions}>
            <button type="button" onClick={() => { void mutate('read', unread.map(item => item.id)) }} disabled={unread.length === 0 || busy}>{t('notice.markRead')}</button>
            <button type="button" onClick={() => { void mutate('dismiss', items.map(item => item.id)) }} disabled={items.length === 0 || busy}>{t('notice.clearAll')}</button>
          </div>
        </header>
        <button className={css.preference} type="button" disabled={preference === undefined || preferenceBusy}
          onClick={() => { void togglePreference() }}>{t(preferenceLabel)}</button>
        {preference === 'denied' && <p className={css.message} role="status">{t('notice.desktopDenied')}</p>}
        {preference === 'unavailable' && <p className={css.message} role="status">{t('notice.permissionError')}</p>}
        {failed && <p className={css.message} role="alert">{t('notice.error')}</p>}
        {loading || items.length > 0 || failed ? null : <p className={css.message}>{t('notice.empty')}</p>}
        {items.length > 0 && <ul className={css.list}>{[...items].sort((a, b) => b.createdAt - a.createdAt).map((item) => {
          const outcome = item.kind === undefined ? undefined : t(outcomeKeys[item.kind])
          const sessionId = item.sessionId
          const session = sessionId === undefined ? undefined : describeSession(sessionId)
          const date = new Date(item.createdAt)
          return <li key={item.id} className={css.item} data-unread={!item.read}>
            <div className={css.itemHeader}>
              <time className={css.time} dateTime={date.toISOString()}>{timestampFormat.format(date)}</time>
              <Tooltip label={t('notice.dismiss')} portal><button className={css.dismiss} type="button" aria-label={t('notice.dismiss')}
                disabled={busy} onClick={() => { void mutate('dismiss', [item.id]) }}>
                <IconCloseOutlineMedium size={14} />
              </button></Tooltip>
            </div>
            {session !== undefined && <p className={css.source}>{session.workspace ?? t('notice.ungrouped')} · {session.title}</p>}
            {item.title && outcome !== undefined && <p className={css.outcome}>{outcome}</p>}
            <strong className={css.itemTitle}>{item.title || outcome}</strong>
            {item.body && <p className={css.body}>{item.body}</p>}
            {sessionId !== undefined && session !== undefined && <button className={css.session} type="button" onClick={() => {
              if (!item.read) void mutate('read', [item.id])
              close()
              openSession(sessionId)
            }}>{t('notice.openSession')}</button>}
          </li>
        })}</ul>}
      </section>
    </MenuSurface>, document.body)}
  </div>
}
