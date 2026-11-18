import { useEffect, useRef, useState, type CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import { MenuSurface, Tooltip, useAnchoredPosition, useDismissOnOutsidePointer } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { deliverBackgroundNotification } from './background-notice.ts'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import css from './NotificationBell.module.css'

/** One owner-visible, process-local notification returned by the Host. */
export interface UserNotification {
  id: string
  title: string
  body: string
  delivery: 'native' | 'browser'
  createdAt: number
  read: boolean
  kind?: 'job-completed' | 'job-failed' | 'job-killed'
}

function isNotice(value: unknown): value is UserNotification {
  if (typeof value !== 'object' || value === null) return false
  const item = value as Record<string, unknown>
  return typeof item.id === 'string' && typeof item.title === 'string' && typeof item.body === 'string'
    && (item.delivery === 'native' || item.delivery === 'browser') && typeof item.createdAt === 'number' && typeof item.read === 'boolean'
    && (item.kind === undefined || item.kind === 'job-completed' || item.kind === 'job-failed' || item.kind === 'job-killed')
}

/** Root-slot notification inbox; the Host owns records and read state. */
export function NotificationBell({ t }: PropsRuntime<'shell.topbar.right'> & PropsLocale<'job'>) {
  const [items, setItems] = useState<UserNotification[]>([])
  const [open, setOpen] = useState(false)
  const [failed, setFailed] = useState(false)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const position = useAnchoredPosition({ open, anchorRef: root, panelRef: panel, gap: 5, margin: 12 })
  useDismissOnOutsidePointer(root, open, setOpen, panel)
  const known = useRef<Set<string> | undefined>(undefined)
  const inflight = useRef(false)
  const mounted = useRef(false)
  const marking = useRef(false)
  const revision = useRef(0)
  const [enabled, setEnabled] = useState(() => {
    try { return localStorage.getItem('dsh.bell.browser-enabled') === 'true' } catch (_error) { return false }
  })
  useEffect(() => {
    mounted.current = true
    const controller = new AbortController()
    const refresh = async () => {
      if (inflight.current || marking.current) return
      inflight.current = true
      const startedAtRevision = revision.current
      try {
        const response = await fetch('api/user-notifications', { signal: controller.signal, cache: 'no-store' })
        if (!response.ok) throw new Error('Notification inbox unavailable')
        const data: unknown = await response.json()
        if (typeof data !== 'object' || data === null || !('notifications' in data) || !Array.isArray(data.notifications) || !data.notifications.every(isNotice)) throw new Error('Invalid notification inbox')
        if (!mounted.current || marking.current || startedAtRevision !== revision.current) return
        const notices: UserNotification[] = data.notifications
        if (known.current !== undefined) for (const item of notices) {
          if (!known.current.has(item.id) && !item.read && item.delivery === 'browser') {
            let optedIn = false
            try { optedIn = localStorage.getItem('dsh.bell.browser-enabled') === 'true' } catch (_error) { /* Suppress delivery when storage is unavailable. */ }
            void deliverBackgroundNotification({ id: item.id, delivery: item.delivery, title: t('notice.title'), body: t('notice.background'), optedIn })
          }
        }
        known.current = new Set(notices.map(item => item.id))
        setItems(notices)
        setFailed(false)
      } catch (_error) {
        if (!controller.signal.aborted && mounted.current) setFailed(true)
      } finally { inflight.current = false; if (mounted.current) setLoading(false) }
    }
    void refresh()
    const timer = setInterval(() => { void refresh() }, 3000)
    return () => { mounted.current = false; controller.abort(); clearInterval(timer) }
  }, [t])
  const markRead = async () => {
    const ids = items.filter(item => !item.read).map(item => item.id)
    if (ids.length === 0) return
    marking.current = true
    revision.current += 1
    setBusy(true)
    try {
      const response = await fetch('api/user-notifications', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ids }) })
      if (!response.ok) throw new Error('Unable to mark notifications read')
      const result: unknown = await response.json()
      if (typeof result !== 'object' || result === null || !('ok' in result) || result.ok !== true) throw new Error('Invalid read response')
      if (mounted.current) {
        setItems(previous => previous.map(item => ids.includes(item.id) ? { ...item, read: true } : item))
        setFailed(false)
      }
    } catch (_error) { if (mounted.current) setFailed(true) } finally { marking.current = false; if (mounted.current) setBusy(false) }
  }
  const unread = items.filter(item => !item.read).length
  const enable = async () => {
    try {
      if (typeof Notification === 'undefined' || await Notification.requestPermission() !== 'granted') throw new Error('Permission unavailable')
      localStorage.setItem('dsh.bell.browser-enabled', 'true')
      setEnabled(true)
      setFailed(false)
    } catch (_error) { setFailed(true) }
  }
  const measure: CSSProperties = { visibility: 'hidden', left: 0, top: 0 }
  return <div ref={root} className={css.root}>
    <Tooltip label={t('notice.title')}><button ref={trigger} className={css.trigger} type="button" aria-label={t('notice.title')} aria-expanded={open} onClick={() => setOpen(value => !value)}>
      <svg width="18" height="18" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M8 2a4 4 0 0 0-4 4v3l-1.2 2.1a.5.5 0 0 0 .43.75h9.54a.5.5 0 0 0 .43-.75L12 9V6a4 4 0 0 0-4-4ZM6.5 12.5a1.5 1.5 0 0 0 3 0" stroke="currentColor" strokeWidth="1.5" /></svg>
      {unread > 0 && <span className={css.badge}>{unread > 99 ? '99+' : unread}</span>}
    </button></Tooltip>
    {open && createPortal(<MenuSurface ref={panel} className={css.panel} style={position ?? measure} onKeyDown={(event) => { if (event.key === 'Escape') { setOpen(false); trigger.current?.focus() } }}>
      <section aria-label={t('notice.title')}>
        <header><strong>{t('notice.title')}</strong><button type="button" onClick={() => { void markRead() }} disabled={unread === 0 || busy}>{t('notice.markRead')}</button></header>
        <button type="button" disabled={enabled} onClick={() => { void enable() }}>{t(enabled ? 'notice.enabled' : 'notice.enable')}</button>
        {failed && <p role="alert">{t('notice.error')}</p>}
        {loading ? null : items.length === 0 ? (!failed && <p>{t('notice.empty')}</p>) : <ul>{[...items].sort((a, b) => b.createdAt - a.createdAt).slice(0, 50).map(item => <li key={item.id} data-unread={!item.read}><strong>{item.title || (item.kind === 'job-completed' ? t('notice.completed') : item.kind === 'job-failed' ? t('notice.failed') : item.kind === 'job-killed' ? t('notice.killed') : '')}</strong><p>{item.body || (item.kind ? t('notice.jobBody') : '')}</p></li>)}</ul>}
      </section>
    </MenuSurface>, document.body)}
  </div>
}
