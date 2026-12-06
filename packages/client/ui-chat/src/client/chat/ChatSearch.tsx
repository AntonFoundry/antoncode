/** Incremental, occurrence-local search over one rendered Chat viewport. */
import { useEffect, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, RefObject } from 'react'
import type { ChatViewSlotProps } from '../contract/slots.ts'
import css from './ChatSearch.module.css'

interface ChatSearchProps {
  /** The rendered Chat column searched by this occurrence. */
  readonly columnRef: RefObject<HTMLDivElement | null>
  /** Allow the flow to render loaded history while Find is active. */
  readonly onOpenChange: (open: boolean) => void
  /** Localized Chat strings. */
  readonly t: ChatViewSlotProps['t']
}

const SEARCH_HIDDEN = '[hidden], [inert], [aria-hidden="true"], [data-turn-process-hidden="true"]'

function matchingRows(root: HTMLElement, needle: string): HTMLElement[] {
  const rows = new Map<HTMLElement, string>()
  const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const parent = node.parentElement
    const row = parent?.closest<HTMLElement>('[data-chat-anchor-key]')
    if (row == null || parent?.closest(SEARCH_HIDDEN) != null) continue
    rows.set(row, (rows.get(row) ?? '') + node.textContent)
  }
  return [...rows].filter(([, text]) => text.toLowerCase().includes(needle)).map(([row]) => row)
}

/**
 * Search the mounted content of one Chat occurrence without changing its React-owned text.
 * @param props - viewport root and localized copy.
 * @returns the in-viewport incremental-search bar.
 */
export function ChatSearch({ columnRef, onOpenChange, t }: ChatSearchProps) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [matches, setMatches] = useState<HTMLElement[]>([])
  const [selected, setSelected] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const rootRef = useRef<HTMLDivElement>(null)

  const previousFocus = useRef<HTMLElement | null>(null)
  const close = (restoreFocus: boolean): void => {
    if (restoreFocus && previousFocus.current?.isConnected === true) previousFocus.current.focus({ preventScroll: true })
    previousFocus.current = null
    setOpen(false)
    onOpenChange(false)
    setQuery('')
    setMatches([])
    setSelected(0)
  }

  const move = (delta: number): void => {
    setSelected(current => matches.length === 0 ? 0 : (current + delta + matches.length) % matches.length)
  }

  useEffect(() => {
    const root = rootRef.current
    if (root === null) return
    const onOpen = (): void => {
      if (inputRef.current !== null) {
        inputRef.current.focus({ preventScroll: true })
        return
      }
      const active = root.ownerDocument.activeElement
      previousFocus.current = active instanceof HTMLElement ? active : null
      setOpen(true)
      onOpenChange(true)
    }
    root.addEventListener('chat-search:open', onOpen)
    return () => { root.removeEventListener('chat-search:open', onOpen) }
  }, [onOpenChange])

  useEffect(() => {
    if (open) inputRef.current?.focus({ preventScroll: true })
  }, [open])

  useEffect(() => {
    const root = columnRef.current
    const needle = query.trim().toLowerCase()
    if (root === null || !open || needle === '') return
    let marked: HTMLElement[] = []
    const clear = (): void => {
      for (const row of marked) {
        row.removeAttribute('data-chat-search-match')
        row.removeAttribute('data-chat-search-current')
      }
    }
    const scan = (): void => {
      const next = matchingRows(root, needle)
      if (next.length === marked.length && next.every((row, index) => row === marked[index])) return
      clear()
      marked = next
      for (const row of marked) row.setAttribute('data-chat-search-match', '')
      setMatches(marked)
      setSelected(current => Math.min(current, Math.max(0, marked.length - 1)))
    }
    scan()
    const observer = new MutationObserver(scan)
    observer.observe(root, { subtree: true, childList: true, characterData: true, attributes: true,
      attributeFilter: ['hidden', 'inert', 'aria-hidden', 'data-turn-process-hidden'] })
    return () => { observer.disconnect(); clear() }
  }, [columnRef, open, query])

  useEffect(() => {
    for (const row of matches) row.removeAttribute('data-chat-search-current')
    const current = matches[selected]
    if (current === undefined) return
    current.setAttribute('data-chat-search-current', '')
    current.scrollIntoView({ block: 'center', inline: 'nearest' })
  }, [matches, selected])

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.nativeEvent.isComposing) return
    const control = event.ctrlKey && !event.metaKey && !event.altKey
    if (event.key === 'Escape' || (control && event.key.toLowerCase() === 'g')) {
      event.preventDefault()
      close(true)
      return
    }
    const find = event.metaKey && !event.ctrlKey && !event.altKey && event.code === 'KeyF'
    const next = control && (event.code === 'KeyS' || event.key.toLowerCase() === 's')
    const previous = control && (event.code === 'KeyR' || event.key.toLowerCase() === 'r')
    if (find || next || previous || (event.key === 'Enter' && event.target === inputRef.current)) {
      event.preventDefault()
      move(previous || event.shiftKey ? -1 : 1)
    }
  }

  return (
    <div ref={rootRef} className={css.seat} data-chat-search="">
      {open && <div className={css.root} role="search" aria-label={t('search.label')} onKeyDown={onKeyDown}>
        <input
          ref={inputRef}
          className={css.input}
          value={query}
          aria-label={t('search.label')}
          placeholder={t('search.placeholder')}
          onChange={(event) => { setQuery(event.target.value); setMatches([]); setSelected(0) }}
        />
        <span className={css.count} aria-live="polite">
          {t('search.count', { current: matches.length === 0 ? 0 : selected + 1, total: matches.length })}
        </span>
        <button type="button" className={css.action} aria-label={t('search.previous')} onClick={() => { move(-1) }}>↑</button>
        <button type="button" className={css.action} aria-label={t('search.next')} onClick={() => { move(1) }}>↓</button>
        <button type="button" className={css.action} aria-label={t('search.close')} onClick={() => { close(true) }}>×</button>
      </div>}
    </div>
  )
}
