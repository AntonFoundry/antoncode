/** View-local mounting range for settled history. */
import { useLayoutEffect, useRef, useState, type RefObject } from 'react'

/** A transcript position reserved by a stable in-flow marker. */
export interface ChatWindowTurn {
  readonly turn: number
  readonly anchorKey: string
  readonly tailKey: string | undefined
  readonly entries: number
}

const WINDOW_THRESHOLD = 12
const INITIAL_RECENT_TURNS = 4
const OVERSCAN_FRACTION = 0.25

interface WindowRange {
  readonly first: number
  readonly last: number
}

interface ReadingAnchor {
  readonly element: HTMLElement
  readonly top: number
  readonly scrollTop: number
}

const MARKER = '[data-chat-window-turn]'

/**
 * Keep the latest turn and a small buffer on either side of the reader mounted.
 * @param columnRef - transcript column owned by the Chat viewport.
 * @param turns - stable markers in transcript order.
 * @param initialTurn - turn containing the restored reading anchor, if any.
 * @param findOpen - whether Chat Find needs to visit all loaded rows.
 * @returns per-turn mounting and reserved-height queries.
 */
export function useChatWindow(
  columnRef: RefObject<HTMLDivElement> | undefined, turns: readonly ChatWindowTurn[],
  initialTurn: number | undefined, findOpen: boolean,
): { enabled: boolean; keep: (turn: number) => boolean; height: (turn: ChatWindowTurn) => number } {
  const [range, setRange] = useState<WindowRange | null>(null)
  const heights = useRef(new Map<number, number>())
  const touched = useRef(new Set<number>())
  const correction = useRef<ReadingAnchor | null>(null)
  const enabled = columnRef !== undefined && turns.length > WINDOW_THRESHOLD && typeof ResizeObserver !== 'undefined'
  const latestTurn = turns.at(-1)?.turn
  const initialStart = turns[Math.max(0, turns.length - INITIAL_RECENT_TURNS)]?.turn ?? Infinity
  const keep = (turn: number): boolean => !enabled || findOpen || turn === latestTurn || touched.current.has(turn)
    || (range === null ? turn >= initialStart || turn === initialTurn : turn >= range.first && turn <= range.last)

  useLayoutEffect(() => {
    const column = columnRef?.current
    if (column == null) return
    const retain = (event: Event): void => {
      const target = event.target
      if (!(target instanceof Element)) return
      const turn = Number(target.closest<HTMLElement>('[data-chat-turn]')?.dataset.chatTurn)
      if (Number.isSafeInteger(turn)) touched.current.add(turn)
    }
    column.addEventListener('pointerdown', retain, true)
    column.addEventListener('focusin', retain)
    return () => {
      column.removeEventListener('pointerdown', retain, true)
      column.removeEventListener('focusin', retain)
    }
  }, [columnRef])

  useLayoutEffect(() => {
    const column = columnRef?.current
    const scroller = column?.closest<HTMLElement>('[data-conversation-scroll]') ?? column?.parentElement
    if (!enabled || column === undefined || column === null || scroller == null) return
    const markers = [...column.querySelectorAll<HTMLElement>(MARKER)]
    const end = column.querySelector<HTMLElement>('[data-chat-window-end]')
    if (end === null || markers.length === 0) return
    let frame: number | undefined
    const boxTop = (index: number): number => (markers[index] ?? end).getBoundingClientRect().top
    const atOffset = (top: number): number => {
      let low = 0
      let high = markers.length - 1
      while (low < high) {
        const middle = (low + high) >>> 1
        if (boxTop(middle + 1) <= top) low = middle + 1
        else high = middle
      }
      return low
    }
    const refresh = (): void => {
      frame = undefined
      const height = scroller.clientHeight
      if (height === 0) return
      const top = scroller.getBoundingClientRect().top
      const overscan = height * OVERSCAN_FRACTION
      const first = atOffset(top - overscan)
      const last = atOffset(top + height + overscan)
      const next = { first: Number(markers[first]?.dataset.chatWindowTurn), last: Number(markers[last]?.dataset.chatWindowTurn) }
      if (range?.first === next.first && range.last === next.last) return

      for (const [index, marker] of markers.entries()) {
        const turn = Number(marker.dataset.chatWindowTurn)
        if (marker.hasAttribute('data-chat-window-placeholder') || turn === latestTurn || touched.current.has(turn)
          || (index >= first && index <= last)) continue
        heights.current.set(turn, Math.max(0, boxTop(index + 1) - boxTop(index)))
      }
      const anchor = markers[atOffset(top)] ?? end
      correction.current = { element: anchor, top: anchor.getBoundingClientRect().top, scrollTop: scroller.scrollTop }
      setRange(next)
    }
    const schedule = (): void => { frame ??= requestAnimationFrame(refresh) }
    const anchor = correction.current
    correction.current = null
    if (anchor?.element.isConnected && Math.abs(anchor.scrollTop - scroller.scrollTop) < 1
      && !column.closest('[data-chat-following-tail]')) {
      const delta = anchor.element.getBoundingClientRect().top - anchor.top
      if (Math.abs(delta) > 0.5) scroller.scrollTop += delta
    }
    const resize = new ResizeObserver(schedule)
    resize.observe(scroller)
    resize.observe(column)
    scroller.addEventListener('scroll', schedule, { passive: true })
    schedule()
    return () => {
      if (frame !== undefined) cancelAnimationFrame(frame)
      resize.disconnect()
      scroller.removeEventListener('scroll', schedule)
    }
  }, [columnRef, enabled, findOpen, latestTurn, range, turns])

  return {
    enabled,
    keep,
    height: (turn: ChatWindowTurn): number => heights.current.get(turn.turn) ?? (120 + turn.entries * 18),
  }
}
