/**
 * Emacs-style window-manager frame, registered into the built-in 'root' slot
 * (the web shell renders only 'root'). Renders the persisted window tree
 * (wm.ts) as nested flex splits: each leaf shows one REGISTRY buffer (mode
 * line title: Workspace / Chat / Context / *scratch* / `Dired: <path>`);
 * sibling pairs carry draggable sashes that save the split's weights on release.
 * Chords (keymap.ts) and pane pointerdowns drive the focused
 * leaf; the minibuffer (Minibuffer.tsx) serves switch-buffer, kill-buffer,
 * switch-workspace, and the M-x palette, docked in the flow directly above the
 * echo area (StatusLine.tsx) — the frame's persistent last row carrying the
 * armed-chord echo, transient command feedback, and the focused buffer.
 * C-x C-f opens the ido find-file prompt (IdoFind.tsx): a live, narrowing
 * listing of the workspace directory; Enter on a file opens the file (the
 * opener face routes it to the right viewer), Enter on a directory descends,
 * and C-j lands the full dired window. Winner mode (C-c ←/→) undoes/redoes
 * structural layout changes — the layout history lives in frame refs (the
 * engine persists whole store snapshots, so runtime-only history cannot ride
 * the store without resurrecting stale layouts across reloads); sash weight
 * drags deliberately skip history. Scratch (*scratch*, ScratchBuffer) and
 * dired-lite files buffers (FilesBuffer) render in-leaf. Every window's
 * buffer fills its window: only the HOME sidebar pane (the canonical
 * sidebar leaf in a row split) is pinned to the column width preference —
 * every other window sizes by split weights, whatever buffer it shows. The
 * frame keeps the earlier ports: the session-switch details close, the
 * narrow-viewport sidebar auto-remove, and the 'shell.overlay' layer. Pure
 * component: everything arrives through the four shares.
 */
import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { PointerEvent as ReactPointerEvent } from 'react'
import { createPortal } from 'react-dom'
import type { PropsRenderSlots, PropsRuntime, PropsStore, SnapshotSelectorHook } from '@deepseek-ai/dsh-client-ui-slots'
import type { DirectoryListing } from '@deepseek-ai/dsh-api-remotes/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { Shortcuts } from '@deepseek-ai/dsh-client-shortcuts/client'
import type { SessionStatusSnapshot, UseSessionStatus, UseSessions } from '@deepseek-ai/dsh-client-ui-session/client'
import type { WorkspaceSnapshot } from '@deepseek-ai/dsh-api-workspace-controller/client'
// Type-only: the renderer's SlotMap row for 'root', the slot this frame fills.
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import { BrandWordmark, IconCloseOutlineMedium, IconPanelLeftOutlineMedium, modalSelector } from '@deepseek-ai/dsh-client-ui-primitives'
import type { SidebarOwnerProps, FileViewOwnerProps, RightbarOwnerProps } from './index.ts'
import { viewerKeyFor } from './file-view.ts'
import {
  clampWidth, CONTEXT_DEFAULT, CONTEXT_MAX, CONTEXT_MIN,
  DETAILS_DEFAULT, SIDEBAR_AUTO_COLLAPSE, SIDEBAR_COLLAPSED, SIDEBAR_DEFAULT, SIDEBAR_MAX, SIDEBAR_MIN,
} from './columns.ts'

/** Untouched-preference sidebar share of the frame width (committed baseline). */
const SIDEBAR_SHARE = 0.18
/** Sidebar share ceiling for dragged preferences. */
const SIDEBAR_SHARE_MAX = 0.2
import type { createLayoutStore, LayoutMode, ScratchState, WmState } from './stores.ts'
import { COMMANDS, PREFIX_HINTS, parseChord, type ArmedPrefix, type WmCommand, type WmNavigationCommand } from './keymap.ts'
import { Minibuffer, type MinibufferCandidate } from './Minibuffer.tsx'
import { WorkspaceTabs, readOpenWorkspaceTabs } from './WorkspaceTabs.tsx'
import { AgentGrid, buildAgentBoard, rootSessionId, type AgentBoardTranslate } from './AgentGrid.tsx'
import { FileViewer } from './FileViewer.tsx'
import { IdoFind } from './IdoFind.tsx'
import { StatusLine } from './StatusLine.tsx'
import { ScratchBuffer } from './ScratchBuffer.tsx'
import { FilesBuffer } from './FilesBuffer.tsx'
import {
  SINGLETON_BUFFERS, SCRATCH_BUFFER_ID, SESSION_BUFFER_ID, WM_LEAF_DETAILS, WM_LEAF_SIDEBAR, bufferRoster, bufferTitle,
  canClose, cycleLeafTab, defaultTree, migrateLegacyConversation,
  isSingletonBuffer,
  ensureBuffer, ensureSingletons, findBuffer, findFirstLeaf, findLeaf, firstLeafId, focusDirection, lastLeafId,
  moveLeafTabbed, normalizeTree,
  sessionBuffer,
  splitOutLeaf, tabInto, tabNeighborLeaf,
  SIDEBAR_REATTACH_WEIGHT,
  toggleTabbed,
  WEBCAM_BUFFER_ID, webcamBuffer,
  type WmDir,
  flipWithSibling, keepOnlyLeaf, killBuffer, leafIds, removeLeaf, scratchBuffer, setWeights, splitLeaf, swapBuffer, tidyTree,
  type WmBuffer, type WmBufferKind, type WmDirection, type WmNode, type WmSplit,
} from './wm.ts'
import { requestHarnessRestart, waitAndReload } from './bridge.ts'
import css from './WmFrame.module.css'

/** Viewport width below which the sidebar leaf auto-removes. */
const SIDEBAR_NARROW = 900

/** Minimum pane widths in px: sidebar clamps tighter than the other buffers. */
const SIDEBAR_PANE_MIN = 200
/** Minimum pane width for non-sidebar panes. */
const PANE_MIN = 240

/** Winner history cap (window layouts). */
const HISTORY_CAP = 50

/**
 * Injected share: the renderer-bound wm + scratch selector hooks, their write
 * callbacks, and the host/workspace resolvers (apply closures over
 * ctx.workspaces / ctx.sessions — components never see ctx).
 */
export interface WmFrameInjected {
  /** Selector hook over the wm store snapshot (bound from the inject hooks compartment). */
  useWm: SnapshotSelectorHook<WmState>
  /** Selector hook over the scratch-text store (bound from the inject hooks compartment). */
  useScratch: SnapshotSelectorHook<ScratchState>
  /** Write a transformed tree. */
  setTree: (tree: WmNode) => void
  /** Record whether the sidebar leaf's absence came from the narrow auto-drop (persisted with the tree). */
  setSidebarBootDropped: (dropped: boolean) => void
  /** Move the focus cursor (undefined = first leaf). */
  setFocus: (leafId: string | undefined) => void
  /** Write the buffer registry. */
  setBuffers: (buffers: WmBuffer[]) => void
  /** Set the frame's viewing mode ('agent' | 'code' | 'chat') and persist it. */
  setMode: (mode: LayoutMode) => void
  /** Heal a pre-registry persisted snapshot (seed the singleton buffers). */
  reconcileBuffers: () => void
  /**
   * Re-pin one pane's window to a session by id (per-window session
   * buffers): ensure the session buffer registry entry and swap that leaf's
   * buffer, without touching the global selection.
   */
  rebindPane: (leafId: string, sessionId: string) => void
  /**
   * Sync the sessions service's pinned-pane stage set to the given ids
   * (per-window session buffers): every pinned id's history window opens
   * without moving the global selection, and blank pinned sessions become
   * sidebar-visible. Called by the frame on every window-tree change.
   */
  syncStagedSessions: (sessionIds: readonly string[]) => void
  /** Write the sidebar width preference (px) — the pinned sidebar pane resizes through it. */
  setSidebarWidth: (px: number) => void
  /** Persist the *scratch* text. */
  writeScratch: (text: string) => void
  /**
   * Select the saved Conversation or the most recent available one. An empty
   * workspace clears the selection without creating a Session.
   */
  openWorkspace: (workspaceId: string | undefined, preferredSession?: string) => void
  openSession: (sessionId: string) => void
  /** Resolve the owning plugin's action and availability for an explicit command selection. */
  resolveNavigationCommand: (command: WmNavigationCommand, target: Element | null, modal: string | null) =>
  ReturnType<Shortcuts['resolveCommand']>
  /** Localized workspace navigation labels. */
  workspaceText: import('@deepseek-ai/dsh-client-locale/client').TranslateNS<'layout.workspaces'>
  /** Interrupt one session's active turn; reject on failure for the board to report. */
  interruptSession: (sessionId: string) => Promise<void>
  /** Await prompt admission for one session; reject without clearing the board draft. */
  promptSession: (sessionId: string, text: string, mode: 'queue' | 'steer') => Promise<void>
  /** Localized Agents board labels. */
  agentBoardText: AgentBoardTranslate
  /** Read one text file inline (the file-viewer buffer's body). */
  readTextFile: (path: string) => Promise<{ content: string; truncated: boolean } | undefined>
  /** Streaming media URL for one path (the inline image/video viewers' src). */
  mediaUrl: (path: string) => string
  /** The frame's theme palette (compos load-theme's candidates). */
  themeList: () => { id: string; colorScheme: string }[]
  /** Load one palette theme by id and persist the choice. */
  loadTheme: (id: string) => void
  /** Live-preview a palette id; null restores the pre-prompt theme. */
  previewTheme: (id: string | null) => void
  /** List one directory level (absent path = host home). */
  listDirectory: (path?: string, opts?: { includeFiles?: boolean }, signal?: AbortSignal) => Promise<DirectoryListing>
  /** Open a path with the host OS default application. */
  openPath: (path: string) => Promise<void>
  /** Expand the right panel's surface when a window shows its buffer (no-op while expanded or without a Session). */
  expandRightPanel: () => void
  /** Snapshot the Context buffers when the minibuffer opens. */
  listContextBuffers: () => { sessionId: string; id: string; title: string; detail?: string }[]
  /** Reveal an existing tab inside the newly selected Session. */
  revealContextBuffer: (id: string) => boolean
  /** Switch tabs inside the focused Context pane. */
  cycleContextBuffer: (step: -1 | 1) => boolean
  /** Move the selected Context tab into a group or split. */
  groupContextBuffer: (split: boolean) => boolean
  /** Await terminal disposal before removing its buffer; rejection retains the view. */
  disposeTerminalSession: (sessionId: string) => Promise<void>
}

/** Full composed props: runtime share + child-slot render share + store share + injected wm face. */
export type WmFrameProps =
  & PropsRuntime<'root'>
  & PropsRenderSlots<'sidebar' | 'main' | 'rightbar' | 'shell.bottom' | 'settings.view' | 'shell.overlay' | 'terminal.view' | 'webcam.view' | 'shell.topbar.left' | 'shell.topbar.right' | 'file.view'>
  & PropsStore<ReturnType<typeof createLayoutStore>>
  & WmFrameInjected
  // Supplied by the slot runtime from the session and workspace controllers.
  // Named through their exported hook types rather than merged globals: both
  // packages depend on this one, so a GlobalStandardProps import would close a
  // reference cycle, while a type-only import of the hook alias does not.
  & {
    /** Selector hook over the session list and current selection. */
    useSessions: UseSessions
    /** Live running and interaction status, independent of opened Session views. */
    useSessionStatus: UseSessionStatus
    /** Selector hook over the pure Workspace Controller snapshot. */
    useWorkspaces: SnapshotSelectorHook<WorkspaceSnapshot>
  }

/** Fresh node id (leaves and files buffers): page counter + random suffix. */
let nodeSeq = 0
function freshId(prefix: string): string {
  nodeSeq += 1
  return `${prefix}:${nodeSeq}:${Math.random().toString(36).slice(2, 8)}`
}
const freshLeafId = (): string => freshId('wm:leaf')
const freshFilesBuffer = (): WmBuffer => ({ id: freshId('buffer:files'), kind: 'files' })

/**
 * The session the main view is showing: the one a main-view consumer retains.
 * Upstream keeps view selection out of the sessions controller, so this is
 * derived from the list's own retain counts rather than read from a `current`
 * field (which `SessionListState` no longer has).
 * @param list - the session list snapshot.
 * @returns the retained main-view session id, or undefined when none is.
 */
function mainSessionIdOf(list: SessionListState): SessionId | undefined {
  for (const session of Object.values(list.byId)) {
    if ((session.retainedBy.mainView ?? 0) > 0) return session.id
  }
  return undefined
}

const EMPTY_BOARD_STATUS: SessionStatusSnapshot = new Map()

/** Agent-board viewing preferences persisted per workspace. */
interface BoardPrefs {
  /** Minimum pane width driving the auto-fit column count. */
  paneWidth: number
  /** The zoomed tile's Session id, persisted with the workspace layout. */
  zoomed?: string | undefined
}

/** Minimum px size of one child subtree of a split (spec: sidebar 200, rest 240). */
function minPxOf(node: WmNode): number {
  return (node.kind === 'leaf' && (node.buffer === 'sidebar' || node.buffer === 'details')) ||
    (node.kind === 'split' && (hasLeafBuffer(node, 'sidebar') || hasLeafBuffer(node, 'details')))
    ? SIDEBAR_PANE_MIN
    : PANE_MIN
}

/** Whether a subtree contains any leaf displaying the given buffer. */
function hasLeafBuffer(node: WmNode, buffer: WmBufferKind): boolean {
  if (node.kind === 'leaf') return node.buffer === buffer
  return node.children.some(child => hasLeafBuffer(child, buffer))
}

/**
 * Whether a subtree contains any leaf showing a chat surface: a session
 * buffer (any pin state) or the legacy conversation id pre-migration.
 */
function hasChatLeaf(node: WmNode): boolean {
  if (node.kind === 'leaf') {
    return node.buffer === SESSION_BUFFER_ID || node.buffer === 'conversation' || node.buffer.startsWith('buffer:session:')
  }
  return node.children.some(hasChatLeaf)
}

/**
 * Mode-line title of one registry buffer: the base title, with a PINNED
 * session buffer refined by its session's display title (follow-current
 * stays the plain 'Chat').
 */
function bufferDisplayTitle(buffer: WmBuffer, sessionsById: Record<string, { displayTitle: string } | undefined>): string {
  if (buffer.kind === 'session' && buffer.sessionId !== undefined) {
    const summary = sessionsById[buffer.sessionId]
    return `Chat · ${summary?.displayTitle ?? buffer.sessionId}`
  }
  return bufferTitle(buffer)
}

/**
 * Whether one split child represents the workspace sidebar in a row split:
 * either a standalone leaf displaying the sidebar buffer, or a column-split
 * container containing the sidebar alongside stacked tools (but not conversation).
 */
function isSidebarPane(child: WmNode, dir: WmDirection): boolean {
  if (dir !== 'row') return false
  if (child.kind === 'leaf') return child.buffer === 'sidebar'
  return child.dir === 'column' && hasLeafBuffer(child, 'sidebar') && !hasChatLeaf(child)
}

/**
 * Whether one split child represents the c0ntext sidebar in a row split:
 * either a standalone leaf displaying the details (Context) buffer, or a column-split
 * container containing Context alongside stacked tools (like terminal, but not conversation).
 */
function isContextPane(child: WmNode, dir: WmDirection): boolean {
  if (dir !== 'row') return false
  if (child.kind === 'leaf') return child.buffer === 'details'
  return child.dir === 'column' && hasLeafBuffer(child, 'details') && !hasChatLeaf(child)
}

/** Determine the sidebar kind of a child in a row split, if any. */
function paneSidebarKind(child: WmNode, dir: WmDirection): 'sidebar' | 'context' | undefined {
  if (dir !== 'row') return undefined
  if (isSidebarPane(child, dir)) return 'sidebar'
  if (isContextPane(child, dir)) return 'context'
  return undefined
}

/** Directional move icon: a chevron pointing at the travel direction. */
function MoveIcon({ dir }: { dir: 'left' | 'right' | 'up' | 'down' }) {
  const rotation = dir === 'left' ? 0 : dir === 'right' ? 180 : dir === 'up' ? 90 : 270
  return (
    <svg
      viewBox="0 0 16 16" width={18} height={18} aria-hidden
      style={{ transform: `rotate(${rotation}deg)` }}
    >
      <path d="M10 3 5 8l5 5" fill="none" stroke="currentColor" strokeWidth="1.5" />
    </svg>
  )
}

function ExpandIcon() {
  return (
    <svg viewBox="0 0 16 16" width={18} height={18} aria-hidden>
      <path d="M2 6V2h4M14 6V2h-4M2 10v4h4M14 10v4h-4" fill="none" stroke="currentColor" strokeWidth="1.5" />
    </svg>
  )
}

function RestoreIcon() {
  return (
    <svg viewBox="0 0 16 16" width={18} height={18} aria-hidden>
      <path d="M2.5 8a5.5 5.5 0 1 0 1.6-3.9" fill="none" stroke="currentColor" strokeWidth="1.5" />
      <path d="M2.5 2.5V6h3.5" fill="none" stroke="currentColor" strokeWidth="1.5" />
    </svg>
  )
}

function TidyIcon() {
  return (
    <svg viewBox="0 0 16 16" width={18} height={18} aria-hidden>
      <rect x="2" y="2" width="5.5" height="5.5" rx="1" fill="none" stroke="currentColor" strokeWidth="1.3" />
      <rect x="8.5" y="2" width="5.5" height="5.5" rx="1" fill="none" stroke="currentColor" strokeWidth="1.3" />
      <rect x="2" y="8.5" width="5.5" height="5.5" rx="1" fill="none" stroke="currentColor" strokeWidth="1.3" />
      <rect x="8.5" y="8.5" width="5.5" height="5.5" rx="1" fill="none" stroke="currentColor" strokeWidth="1.3" />
    </svg>
  )
}

/** Exported for sibling shells; the c0ntext toggle plugin inlines its own copy. */
export function ContextIcon() {
  return (
    <svg viewBox="0 0 16 16" width="18" height="18" aria-hidden>
      <rect x="1" y="2" width="14" height="12" rx="2" fill="none" stroke="currentColor" strokeWidth="1.5" />
      <line x1="10.5" y1="2" x2="10.5" y2="14" stroke="currentColor" strokeWidth="1.5" />
    </svg>
  )
}

/** Split-below mode-line icon: a 16x16 pane outline split by a horizontal line. */
function SplitBelowIcon() {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden>
      <rect x="2" y="2" width="12" height="12" rx="2" fill="none" stroke="currentColor" strokeWidth="1.5" />
      <line x1="2" y1="8" x2="14" y2="8" stroke="currentColor" strokeWidth="1.5" />
    </svg>
  )
}

/** Split-right mode-line icon: the same pane outline split by a vertical line. */
function SplitRightIcon() {
  return (
    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden>
      <rect x="2" y="2" width="12" height="12" rx="2" fill="none" stroke="currentColor" strokeWidth="1.5" />
      <line x1="8" y1="2" x2="8" y2="14" stroke="currentColor" strokeWidth="1.5" />
    </svg>
  )
}

/**
 * Translate the divider without reflowing pane contents until release.
 * Pointer capture keeps the drag attached while the divider previews the new edge.
 */
function Sash(props: {
  dir: WmDirection
  onStart: (sash: HTMLDivElement) => SashDragBase
  onDelta: (base: SashDragBase, delta: number, commit: boolean) => number
}) {
  const [dragging, setDragging] = useState(false)
  const origin = useRef(0)
  const latest = useRef(0)
  const frame = useRef<number | null>(null)
  const gesture = useRef<{ pointerId: number; sash: HTMLDivElement; base: SashDragBase } | null>(null)
  const callbacks = useRef(props)
  callbacks.current = props
  useEffect(() => () => {
    if (frame.current !== null) cancelAnimationFrame(frame.current)
    gesture.current?.sash.style.removeProperty('transform')
  }, [])

  const onPointerDown = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    if (gesture.current !== null || e.button !== 0) return
    e.preventDefault()
    e.currentTarget.setPointerCapture(e.pointerId)
    gesture.current = { pointerId: e.pointerId, sash: e.currentTarget, base: callbacks.current.onStart(e.currentTarget) }
    origin.current = props.dir === 'row' ? e.clientX : e.clientY
    latest.current = origin.current
    setDragging(true)
  }, [props.dir])
  const onPointerMove = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    const active = gesture.current
    if (active?.pointerId !== e.pointerId) return
    latest.current = props.dir === 'row' ? e.clientX : e.clientY
    frame.current ??= requestAnimationFrame(() => {
      frame.current = null
      const offset = callbacks.current.onDelta(active.base, latest.current - origin.current, false)
      const axis = props.dir === 'row' ? 'X' : 'Y'
      active.sash.style.transform = `translate${axis}(${offset}px)`
    })
  }, [props.dir])
  const onPointerUp = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    const active = gesture.current
    if (active?.pointerId !== e.pointerId) return
    gesture.current = null
    e.currentTarget.releasePointerCapture(e.pointerId)
    if (frame.current !== null) { cancelAnimationFrame(frame.current); frame.current = null }
    const position = props.dir === 'row' ? e.clientX : e.clientY
    active.sash.style.removeProperty('transform')
    callbacks.current.onDelta(active.base, position - origin.current, true)
    setDragging(false)
  }, [props.dir])
  const onLostPointerCapture = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    const active = gesture.current
    if (active?.pointerId !== e.pointerId) return
    gesture.current = null
    if (frame.current !== null) { cancelAnimationFrame(frame.current); frame.current = null }
    active.sash.style.removeProperty('transform')
    setDragging(false)
  }, [])

  return (
    <div
      className={`${css.sash} ${css[props.dir]}`}
      data-dragging={dragging || undefined}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onLostPointerCapture}
      onLostPointerCapture={onLostPointerCapture}
    />
  )
}

function requestChatSearch(frame: HTMLElement | null, origin: Element | null): boolean {
  if (frame === null || frame.ownerDocument.querySelector(modalSelector) !== null) return false
  const pane = origin?.closest('[data-wm-leaf]') ?? frame.querySelector('[data-wm-leaf][data-focused]')
  if (pane === null || !frame.contains(pane)) return false
  const conversation = origin?.closest('[data-conversation-content]') ?? pane
  const entries = [...conversation.querySelectorAll<HTMLElement>('[data-chat-search]')]
    .filter(entry => entry.closest('[hidden], [inert], [aria-hidden="true"]') === null)
  if (entries.length !== 1) return false
  entries[0]?.dispatchEvent(new Event('chat-search:open'))
  return true
}

/** Scratch body share (the store-backed text + flush tick). */
interface ScratchBufferShared {
  text: string
  onWrite: (text: string) => void
  flushTick: number
}

/** Files body share (host listing face + registry navigation/kill). */
interface FilesBufferShared {
  listDirectory: (path?: string, opts?: { includeFiles?: boolean }, signal?: AbortSignal) => Promise<DirectoryListing>
  openPath: (path: string) => Promise<void>
  onNavigate: (bufferId: string, path: string | undefined) => void
  onKill: (bufferId: string) => void
}

/** Props threaded through the recursive render. */
interface NodeRenderProps {
  tree: WmNode
  /** The main view's session, used by a conversation pane with no binding of its own. */
  mainSessionId: string | undefined
  focusedId: string | undefined
  buffers: readonly WmBuffer[]
  renderSlot: WmFrameProps['renderSlot']
  sidebarOwner: SidebarOwnerProps & { brandInFrame: true }
  /** The pinned home context pane's px width (the details width preference). */
  contextWidth: number
  /** The right panel's always-mounted surface host, adopted by the window showing its buffer. */
  rightbarDock: RightbarDockShare
  /** Register the current body element for a visible Chat leaf. */
  dockMain: (leafId: string, target: HTMLDivElement | null) => void
  /** The leaf the moving leaf tabbed onto (the drop-shade flash target). */
  tabShade?: string | undefined
  scratch: ScratchBufferShared
  files: FilesBufferShared
  readTextFile: WmFrameProps['readTextFile']
  mediaUrl: WmFrameProps['mediaUrl']
  onFocus: (leafId: string) => void
  onSplit: (leafId: string, dir: WmDirection) => void
  onClose: (leafId: string) => void
  onFlip: (leafId: string) => void
  /** Move one leaf one step in a screen direction (i3-style). */
  onMove: (leafId: string, dir: WmDir) => void
  onToggleExpand: () => void
  expanded: boolean
  onTidy: () => void
  onSplitWeights: (splitId: string, weights: number[]) => void
  onColumnWidth: (kind: 'sidebar' | 'context', width: number) => void
  resolveColumnWidth: (kind: 'sidebar' | 'context', width: number) => number
  workspacePath?: string | undefined
  /** Display titles keyed by session id (pinned session-buffer mode lines). */
  sessionsById: Record<string, { displayTitle: string } | undefined>
  /** Conversation-visible window count ('multi' when a second chat window exists). */
  layoutSpan: 'single' | 'multi'
  /** Re-pin one leaf's window to a session by id (per-window session buffers). */
  rebindPane: (leafId: string, sessionId: string) => void
  onTerminalSessionCreated?: (bufferId: string, sessionId: string) => void
}

/** Frozen gesture base for one sash drag (adjacent weights + split size). */
interface SashDragBase {
  split: WmSplit
  extent: number
  scale: number
  /** When the boundary touches a pinned home pane (sidebar or context): its
   *  side (index), px width, and which preference the drag writes. */
  sidebar: { index: number; width: number; kind: 'sidebar' | 'context' } | null
}

function columnPreference(kind: 'sidebar' | 'context', width: number): number {
  return kind === 'sidebar' ? clampWidth(width, SIDEBAR_MIN, SIDEBAR_MAX) : clampWidth(width, CONTEXT_MIN, CONTEXT_MAX)
}

function contextPaneWidth(preference: number): number {
  return [0, DETAILS_DEFAULT, SIDEBAR_DEFAULT, SIDEBAR_MIN, 384, 460].includes(preference)
    ? CONTEXT_DEFAULT
    : columnPreference('context', preference)
}

/** The frame's right panel host and the window-side callbacks that adopt it. */
interface RightbarDockShare {
  /** Element the `rightbar` occupant is portalled into for the frame's lifetime. */
  host: HTMLElement
  /** Return the host to the frame's hidden parking element when no window shows it. */
  park: () => void
  /** Ask the surface to expand once a window shows its buffer. */
  onShown: () => void
}

/**
 * The window body for the right panel's buffer. The occupant stays mounted in
 * one host, so tools can reach its surface while no window shows it and
 * moving or closing the window never remounts it; this body adopts the host
 * while mounted, sizes the surface to the window, and parks it on unmount.
 * @param props - the frame's dock share.
 * @returns the adopting container.
 */
function RightbarDock({ host, park, onShown }: RightbarDockShare) {
  const ref = useRef<HTMLDivElement | null>(null)
  useLayoutEffect(() => {
    const el = ref.current
    /* v8 ignore next -- the ref is attached by layout-effect time. */
    if (el === null) return
    el.append(host)
    onShown()
    return park
  }, [host, park, onShown])
  return <div ref={ref} className={css.rightbarDock} data-rightbar-dock />
}

function RightbarSurface({ host, initialWidth, viewportWidth, renderSlot }: Pick<WmFrameProps, 'renderSlot'> & {
  host: HTMLElement
  initialWidth: number
  viewportWidth: number
}) {
  const [width, setWidth] = useState(initialWidth)
  useLayoutEffect(() => {
    const measure = (): void => {
      const px = host.clientWidth
      if (px > 0) setWidth(px)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(host)
    return () => { observer.disconnect() }
  }, [host])
  return renderSlot('rightbar', { width, viewportWidth, canShow: true } satisfies RightbarOwnerProps)
}

/**
 * One chat window's body: the selected `main` entry, or the Conversation.
 * Subscribes to the panel id alone so a selection change re-renders only the
 * chat panes. Every chat pane shows the current Session; a pane pinned to
 * another Session still renders the current one (see the package README).
 * @param props - the panel-selection hook and the frame's slot renderer.
 * @returns the main entry occurrence.
 */
const MainPane = memo(function MainPane({ usePanelInfo, renderSlot }: Pick<WmFrameProps, 'usePanelInfo' | 'renderSlot'>) {
  const panelId = usePanelInfo(info => info.activePanelId)
  return renderSlot('main', {}, { entryKey: panelId ?? 'conversation' })
})

/**
 * Match connected pane bodies to portals keyed by leaf. A split can replace
 * a pane's DOM ancestors in one commit while its Conversation stays mounted.
 */
function useMainPaneHosts(tree: WmNode, buffers: readonly WmBuffer[], focusedId: string | undefined, chatVisited: boolean) {
  const targets = useRef(new Map<string, HTMLDivElement>())
  const [hosts, setHosts] = useState<ReadonlyMap<string, HTMLDivElement>>(() => new Map())
  const dockMain = useCallback((leafId: string, target: HTMLDivElement | null) => {
    if (target === null) targets.current.delete(leafId)
    else targets.current.set(leafId, target)
  }, [])
  useLayoutEffect(() => {
    const next = new Map<string, HTMLDivElement>()
    let changed = hosts.size !== targets.current.size
    for (const [leafId, target] of targets.current) {
      const current = hosts.get(leafId)
      const host = current ?? target.ownerDocument.createElement('div')
      if (current === undefined) {
        host.style.display = 'contents'
        changed = true
      }
      if (host.parentNode !== target) target.append(host)
      next.set(leafId, host)
    }
    if (changed) setHosts(next)
  }, [tree, buffers, focusedId, chatVisited, hosts])
  return { hosts, dockMain }
}

/**
 * Render one leaf: the pane (mode line + buffer body). The registry entry
 * decides the body: the three shell slots render at the frame's render site
 * (sidebar receives the layout store's live column state), scratch and files
 * render their own bodies. A pointerdown anywhere in the pane moves the focus
 * cursor; the focused pane's mode line highlights.
 */
function LeafPane(props: NodeRenderProps & { node: Extract<WmNode, { kind: 'leaf' }> }) {
  const {
    node, tree, focusedId, buffers, renderSlot, sidebarOwner, scratch, files, readTextFile, mediaUrl,
    onFocus, onSplit, onClose, onMove, onToggleExpand, expanded, onTidy, workspacePath, onTerminalSessionCreated,
    sessionsById, rightbarDock, dockMain,
  } = props
  const buffer = findBuffer(buffers, node.buffer)
  // A leaf referencing a registry gap falls back by id so a hand-edited or
  // partially migrated snapshot still renders the shell.
  const bufferKind: WmBufferKind = buffer?.kind ?? (isSingletonBuffer(node.buffer) ? node.buffer as WmBufferKind : 'scratch')
  const closeable = canClose(tree, node.id)
  const focused = focusedId === node.id
  const isMain = bufferKind === 'session' || bufferKind === 'conversation'
  const mainDockRef = useCallback((target: HTMLDivElement | null) => { dockMain(node.id, target) }, [dockMain, node.id])
  // The file buffer's dispatch: the owner share is plain data plus the two
  // faces (read + OS-open escape hatch), and the key comes from the pure
  // extension map; an unclaimed key renders the built-in text FileViewer.
  const filePath = buffer?.path ?? node.buffer
  const fileViewOwner: FileViewOwnerProps = {
    path: filePath,
    readText: readTextFile,
    mediaUrl,
    openWithOs: (path) => { void files.openPath(path) },
  }
  const body = bufferKind === 'scratch'
    ? <ScratchBuffer text={scratch.text} onWrite={scratch.onWrite} flushTick={scratch.flushTick} />
    : bufferKind === 'files'
      ? (
        <FilesBuffer
          path={buffer?.path}
          active={focused}
          listDirectory={files.listDirectory}
          openPath={files.openPath}
          onNavigate={(target) => { files.onNavigate(node.buffer, target) }}
          onKill={() => { files.onKill(node.buffer) }}
        />
      )
      : bufferKind === 'file'
        ? renderSlot('file.view', fileViewOwner, {
          entryKey: viewerKeyFor(filePath),
          fallback: <FileViewer path={filePath} readText={readTextFile} />,
        })
        : bufferKind === 'terminal'
          ? renderSlot('terminal.view', {
            sessionId: buffer?.sessionId,
            workspacePath,
            onSessionCreated: (sessionId) => { onTerminalSessionCreated?.(node.buffer, sessionId) },
          })
          : bufferKind === 'webcam'
            ? renderSlot('webcam.view', {})
            : bufferKind === 'settings'
              ? renderSlot('settings.view', {})
              : isMain
                ? null
                : bufferKind === 'sidebar'
                  ? renderSlot('sidebar', sidebarOwner)
                  : <RightbarDock {...rightbarDock} />
  // The title uses the same id-based fallback as the kind: a registry gap
  // (stale snapshot before reconcile) still names singleton leaves.
  const title = buffer !== undefined
    ? bufferDisplayTitle(buffer, sessionsById)
    : bufferTitle({ id: node.buffer, kind: bufferKind })
  // A focused terminal buffer must receive keyboard input immediately: the
  // xterm capture textarea inside the slot occupant takes DOM focus.
  const paneRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    const pane = paneRef.current
    if (pane === null) return
    const onGuestFocus = (event: FocusEvent): void => {
      if (event.target instanceof Element && event.target.hasAttribute('data-native-browser-viewport')) onFocus(node.id)
    }
    pane.addEventListener('focus', onGuestFocus, true)
    return () => { pane.removeEventListener('focus', onGuestFocus, true) }
  }, [node.id, onFocus])
  useEffect(() => {
    if (!focused || bufferKind !== 'terminal') return
    const el = paneRef.current?.querySelector('.xterm-helper-textarea') ?? null
    if (el !== null) (el as HTMLElement).focus()
  }, [focused, bufferKind])
  return (
    <div
      ref={paneRef} className={css.pane} tabIndex={-1} data-wm-leaf={node.id} data-buffer={bufferKind} data-focused={focused || undefined}
    >
      <div className={css.modeLine}>
        <span className={css.bufferName}>{title}</span>
        {/* Tab-drop shade: a brief brand overlay on the pane that absorbed
            the moved window as a new tab. */}
        {props.tabShade === node.id && <div className={css.tabShade} aria-hidden />}
        <span className={css.modeActions}>
          <button
            type="button" className={css.modeButton} aria-label="Split below" title="Split below (C-x 2)"
            onClick={() => { onSplit(node.id, 'column') }}
          >
            <SplitBelowIcon />
          </button>
          <button
            type="button" className={css.modeButton} aria-label="Split right" title="Split right (C-x 3)"
            onClick={() => { onSplit(node.id, 'row') }}
          >
            <SplitRightIcon />
          </button>
          {/* Tidy and expand/restore are single-pane operations (C-x 1 must be
              reachable on the last window, and expand must leave a visible
              restore), so they render unconditionally; only flip and close
              require a sibling leaf. */}
          <button
            type="button" className={css.modeButton} aria-label="Tidy panes" title="Tidy panes (balance all splits)"
            onClick={() => { onTidy() }}
          >
            <TidyIcon />
          </button>
          {/* The four directional moves (i3-style): the pane travels one
              step in the arrow's direction (⌘⇧H/⌘⇧J/⌘⇧K/⌘⇧L). */}
          {(['left', 'right', 'up', 'down'] as const).map(dir => (
            <button
              key={dir}
              type="button" className={css.modeButton} aria-label={`Move pane ${dir}`}
              title={`Move pane ${dir} (⌘⇧${dir === 'left' ? 'H' : dir === 'down' ? 'J' : dir === 'up' ? 'K' : 'L'})`}
              onClick={() => { onMove(node.id, dir) }}
            >
              <MoveIcon dir={dir} />
            </button>
          ))}
          {expanded ? (
            <button
              type="button" className={css.modeButton} aria-label="Restore layout" title="Restore the pre-expand layout"
              onClick={() => { onToggleExpand() }}
            >
              <RestoreIcon />
            </button>
          ) : (
            <button
              type="button" className={css.modeButton} aria-label="Expand pane" title="Expand to full frame (C-x 1)"
              onClick={() => { onToggleExpand() }}
            >
              <ExpandIcon />
            </button>
          )}
          {closeable && (
            <button
              type="button" className={css.modeButton} aria-label="Close" title="Close window (C-x 0)"
              onClick={() => { onClose(node.id) }}
            >
              <IconCloseOutlineMedium size={14} />
            </button>
          )}
        </span>
      </div>
      <div ref={isMain ? mainDockRef : undefined} className={css.paneBody}>{body}</div>
    </div>
  )
}

/**
 * Recursive node renderer: splits lay their children out along `dir` with
 * flex-grow weights and sashes between siblings. A drag uses the neighboring
 * items' combined extent to convert pointer travel into their new weights.
 */
function NodeView(props: NodeRenderProps & { node: WmNode }) {
  const { node, focusedId, buffers, onFocus } = props
  const splitRef = useRef<HTMLDivElement | null>(null)
  const selectedTab = useRef<string | undefined>(undefined)
  if (node.kind === 'leaf') return <LeafPane {...props} node={node} />
  // Tabbed container (i3): a tab strip above exactly one visible child — the
  // focused leaf when it belongs to the group, else the first child. Clicking
  // a tab moves the focus cursor to that leaf (which makes it visible).
  if (node.tabbed === true) {
    const tabIdOf = (child: WmNode): string | undefined =>
      child.kind === 'leaf' ? child.id : firstLeafId(child)
    const activeChild = (focusedId === undefined ? undefined : node.children.find(child => findLeaf(child, focusedId) !== undefined))
      ?? node.children.find(child => child.id === selectedTab.current) ?? node.children[0]
    selectedTab.current = activeChild?.id
    const titleOf = (child: WmNode): string => {
      const id = tabIdOf(child)
      const leaf = id !== undefined ? findLeaf(node, id) : undefined
      const leafBuffer = leaf !== undefined ? findBuffer(buffers, leaf.buffer) : undefined
      const leafKind: WmBufferKind = leafBuffer?.kind
        ?? (leaf !== undefined && isSingletonBuffer(leaf.buffer) ? leaf.buffer as WmBufferKind : 'scratch')
      if (leafBuffer !== undefined) return bufferDisplayTitle(leafBuffer, props.sessionsById)
      return bufferTitle({ id: leaf?.buffer ?? '', kind: leafKind })
    }
    return (
      <div className={css.tabbed}>
        <div className={css.tabStrip} role="tablist" aria-label="Tabbed group">
          {node.children.map((child) => {
            const id = tabIdOf(child)
            const title = titleOf(child)
            return (
              <button
                key={child.id}
                type="button"
                role="tab"
                className={css.tab}
                aria-selected={child === activeChild || undefined}
                title={title}
                onClick={() => { if (id !== undefined) onFocus(id) }}
              >
                {title}
              </button>
            )
          })}
        </div>
        <div className={css.paneWrapper} style={{ display: 'flex', flexDirection: 'column', flex: '1 1 0%' }}>
          {activeChild !== undefined && <NodeView {...props} node={activeChild} />}
        </div>
      </div>
    )
  }
  // Fill guarantee: unpinned children's weights are renormalized over the
  // split's unpinned weight total, keeping Σgrow at exactly 1 whatever the
  // stored weight ratios.
  // Pinned panes: workspace sidebar (left) and c0ntext sidebar (right) are
  // restricted to fixed sidebar sizes when content windows (conversation,
  // terminal, etc.) exist, allowing content windows to expand.
  // When no content windows exist, panes can expand fully to fill the frame.
  const paneKinds = node.children.map(child => paneSidebarKind(child, node.dir))
  const hasContentWindows = paneKinds.includes(undefined)
  const pinned = paneKinds.map((kind) => {
    if (kind === undefined) return undefined
    // When content windows exist (chat, etc.), sidebars restrict to their fixed size so content can expand.
    if (hasContentWindows) return kind
    // When no content windows exist ("if nothing else exist in the windows"):
    // A single remaining pane expands fully.
    if (node.children.length === 1) return undefined
    // When both workspace sidebar and context sidebar exist with no content:
    // the workspace sidebar stays at its fixed rail, while context expands fully.
    if (kind === 'sidebar' && paneKinds.includes('context')) {
      return 'sidebar'
    }
    return undefined
  })
  const pinnedWidth = (kind: 'sidebar' | 'context'): number =>
    kind === 'sidebar' ? props.sidebarOwner.width : props.contextWidth
  const pinAt = (index: number): { index: number; width: number; kind: 'sidebar' | 'context' } | undefined => {
    const kind = pinned[index]
    return kind === undefined ? undefined : { index, width: pinnedWidth(kind), kind }
  }
  const unpinnedTotal = node.weights.reduce((sum, w, i) => sum + (pinned[i] !== undefined ? 0 : w), 0)
  const unpinnedCount = pinned.filter(isPinned => isPinned === undefined).length
  const grow = (weight: number): number => {
    if (unpinnedTotal <= 0) return 1 / Math.max(unpinnedCount, 1)
    return weight / unpinnedTotal
  }
  return (
    <div
      ref={splitRef}
      className={css.split}
      style={{ flexDirection: node.dir === 'row' ? 'row' : 'column' }}
    >
      {node.children.map((child, i) => {
        const pin = pinAt(i)
        return (
          <Fragment key={child.id}>
            {i > 0 && (
              <Sash
                dir={node.dir}
                onStart={(sash) => {
                  const el = splitRef.current
                  const before = sash.previousElementSibling
                  const after = sash.nextElementSibling
                  const size = (element: Element | null): number => {
                    const rect = element?.getBoundingClientRect()
                    return (node.dir === 'row' ? rect?.width : rect?.height) ?? 0
                  }
                  const logicalSize = (node.dir === 'row' ? el?.clientWidth : el?.clientHeight) ?? 0
                  const visualSize = size(el)
                  return {
                    split: node,
                    extent: size(before) + size(after),
                    scale: logicalSize > 0 && visualSize > 0 ? visualSize / logicalSize : 1,
                    sidebar: pin ?? pinAt(i - 1) ?? null,
                  }
                }}
                onDelta={(base, delta, commit) => {
                  if (base.split !== node || delta === 0) return 0
                  const logicalDelta = delta / base.scale
                  if (base.sidebar !== null) {
                    const sign = base.sidebar.index === i - 1 ? 1 : -1
                    const width = base.sidebar.width + sign * logicalDelta
                    if (commit) props.onColumnWidth(base.sidebar.kind, width)
                    return sign * (props.resolveColumnWidth(base.sidebar.kind, width) - base.sidebar.width)
                  }
                  const left = node.children[i - 1]
                  const right = node.children[i]
                  if (left === undefined || right === undefined || base.extent <= 0) return 0
                  const w0 = node.weights[i - 1] ?? 0
                  const w1 = node.weights[i] ?? 0
                  const total = w0 + w1
                  if (total <= 0) return 0
                  const weightPerPx = total / base.extent
                  // A pane squeezed by the window can still grow from its current size.
                  const min0 = Math.min(w0, minPxOf(left) * base.scale * weightPerPx)
                  const min1 = Math.min(w1, minPxOf(right) * base.scale * weightPerPx)
                  const next0 = Math.min(Math.max(w0 + delta * weightPerPx, min0), total - min1)
                  if (commit && next0 !== w0) {
                    const next = node.weights.slice()
                    next[i - 1] = next0
                    next[i] = total - next0
                    props.onSplitWeights(node.id, next)
                  }
                  return (next0 - w0) / weightPerPx / base.scale
                }}
              />
            )}
            <div
              className={css.paneWrapper}
              data-pane={pin?.kind ?? 'content'}
              style={{ display: 'flex', flexDirection: 'column',
                flex: pin === undefined ? `${grow(node.weights[i] ?? 0)} 1 0%` : `0 0 ${pin.width}px` }}
            >
              <NodeView {...props} node={child} />
            </div>
          </Fragment>
        )
      })}
    </div>
  )
}

/**
 * The window-manager frame (see module doc).
 * @param props - the four shares plus the injected wm face.
 * @returns the frame element tree.
 */
export function WmFrame({
  useStore,
  actions,
  usePanelInfo,
  useSessions,
  useSessionStatus,
  useWorkspaces,
  renderSlot,
  useWm,
  useScratch,
  setTree,
  setSidebarBootDropped,
  setFocus,
  setSidebarWidth,
  themeList,
  loadTheme,
  previewTheme,
  setBuffers,
  setMode,
  reconcileBuffers,
  writeScratch,
  openWorkspace,
  openSession,
  resolveNavigationCommand,
  workspaceText,
  interruptSession,
  promptSession,
  agentBoardText,
  readTextFile,
  mediaUrl,
  listDirectory,
  openPath,
  rebindPane,
  syncStagedSessions,
  disposeTerminalSession,
  expandRightPanel,
  listContextBuffers,
  revealContextBuffer,
  cycleContextBuffer,
  groupContextBuffer,
}: WmFrameProps) {
  const panels = useStore(s => s)
  const agentsVisible = panels.mode === 'agent'
  const [chatVisited, setChatVisited] = useState(!agentsVisible)
  if (!agentsVisible && !chatVisited) setChatVisited(true)
  const chatModeRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (chatModeRef.current !== null) chatModeRef.current.inert = agentsVisible
  }, [agentsVisible, chatVisited])
  const wmSnapshot = useWm(s => s)
  const tree = wmSnapshot.tree
  // Pre-registry persisted snapshots carry no buffers array: normalize reads
  // until the mount reconcile heals the persisted copy.
  // A pre-registry persisted snapshot has no buffers array even though WmState declares one.
  // oxlint-disable-next-line typescript/no-unnecessary-condition
  const buffers = useMemo<WmBuffer[]>(() => wmSnapshot.buffers ?? [...SINGLETON_BUFFERS], [wmSnapshot.buffers])
  const focusedLeafId = wmSnapshot.focusedLeafId
  const scratchText = useScratch(s => s.text)
  const buffersRef = useRef(buffers)
  buffersRef.current = buffers
  const focusedIdRef = useRef(focusedLeafId)
  focusedIdRef.current = focusedLeafId
  const frameRef = useRef<HTMLDivElement | null>(null)
  const [viewport, setViewport] = useState(() => window.innerWidth)
  // Chord prefix + minibuffer prompt are frame-local runtime state (keymap.ts
  // owns the pure parsing; the armed prefix is the cross-keypress state).
  const [prefixArmed, setPrefixArmed] = useState<ArmedPrefix>(undefined)
  const [prompt, setPrompt] = useState<'buffer' | 'workspace' | 'find-file' | 'kill-buffer' | 'commands' | 'themes' | 'save-layout' | 'restore-layout' | 'tab-group' | null>(null)
  const [bufferDestination, setBufferDestination] = useState<{ contextId?: string; sessionId: string }>()
  // Restart-in-progress banner: shown while the poll waits for the host.
  const [restarting, setRestarting] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [scratchFlushTick, setScratchFlushTick] = useState(0)
  // Echo area: transient command feedback, self-expiring back to the resting
  // face (the armed chord echoes through prefixArmed directly, never here).
  const [echo, setEcho] = useState<string | undefined>(undefined)
  const echoTimer = useRef<number | undefined>(undefined)
  useEffect(() => () => { window.clearTimeout(echoTimer.current) }, [])
  const notify = useCallback((text: string) => {
    window.clearTimeout(echoTimer.current)
    setEcho(text)
    echoTimer.current = window.setTimeout(() => { setEcho(undefined) }, 4000)
  }, [])
  // Tab-drop shade: the target pane flashes a brand overlay when a directional
  // move tabs the moved window onto it (the non-drag stand-in for i3's drop
  // highlight). Self-expiring; the timer dies with the frame.
  const [tabShade, setTabShade] = useState<string | undefined>(undefined)
  const tabShadeTimer = useRef<number | undefined>(undefined)
  useEffect(() => () => { window.clearTimeout(tabShadeTimer.current) }, [])
  const flashTabShade = useCallback((leafId: string) => {
    window.clearTimeout(tabShadeTimer.current)
    setTabShade(leafId)
    tabShadeTimer.current = window.setTimeout(() => { setTabShade(undefined) }, 700)
  }, [])
  const prefixRef = useRef(prefixArmed)
  prefixRef.current = prefixArmed
  const promptRef = useRef(prompt)
  promptRef.current = prompt

  // Heal a pre-registry persisted snapshot once per instance.
  useEffect(() => { reconcileBuffers() }, [reconcileBuffers])

  // Pinned-pane staging (per-window session buffers): every session buffer a
  // visible leaf shows is staged on the sessions service — its history window
  // opens without moving the global selection, and a blank pinned session
  // stays sidebar-visible. The joined key keeps the sync off identity churn
  // in the tree/buffers arrays.
  const stagedKey = useMemo(() => {
    const ids = new Set<string>()
    for (const leafId of leafIds(tree)) {
      const leaf = findLeaf(tree, leafId)
      if (leaf === undefined) continue
      const buffer = findBuffer(buffers, leaf.buffer)
      if (buffer?.kind === 'session' && buffer.sessionId !== undefined) ids.add(buffer.sessionId)
    }
    return [...ids].sort().join('\n')
  }, [tree, buffers])
  useEffect(() => {
    syncStagedSessions(stagedKey === '' ? [] : stagedKey.split('\n'))
  }, [stagedKey, syncStagedSessions])

  // Winner mode history: frame-local refs (runtime only). Sash weight drags
  // skip history — they are geometry tweaks, not layout changes.
  const historyRef = useRef<WmNode[]>([])
  const futureRef = useRef<WmNode[]>([])

  // Normalize the focus cursor: undefined or a stale (removed) leaf id falls
  // back to the first leaf. Effective focus never renders undefined on a
  // non-empty tree.
  const focusedId = useMemo(() => {
    if (focusedLeafId !== undefined && findLeaf(tree, focusedLeafId) !== undefined) return focusedLeafId
    return firstLeafId(tree)
  }, [tree, focusedLeafId])
  const { hosts: mainPaneHosts, dockMain } = useMainPaneHosts(tree, buffers, focusedId, chatVisited)
  const focusRef = useRef(focusedId)
  focusRef.current = focusedId

  // Sidebar clicks intentionally do not focus the sidebar window. Remember
  // the last chat window separately so selecting a session still changes the
  // conversation view after the sidebar has become the effective focus.
  const lastChatLeafRef = useRef<string | undefined>(undefined)
  useEffect(() => {
    if (focusedId === undefined) return
    const leaf = findLeaf(tree, focusedId)
    if (leaf === undefined) return
    const buffer = findBuffer(buffers, leaf.buffer)
    if (buffer?.kind === 'session' || buffer?.kind === 'conversation') lastChatLeafRef.current = focusedId
  }, [buffers, focusedId, tree])

  // Mirror for callback closures (setTree callbacks read the live tree
  // without re-binding on every render).
  const treeRef = useRef(tree)
  treeRef.current = tree

  /** Structural tree write: pushes the prior layout onto the winner history. */
  const writeTree = useCallback((next: WmNode) => {
    historyRef.current.push(treeRef.current)
    if (historyRef.current.length > HISTORY_CAP) historyRef.current.shift()
    futureRef.current = []
    setTree(next)
  }, [setTree])

  // Feed snapshots for the workspace candidates (both are standard seats).
  const workspaceSnapshot = useWorkspaces(s => s)
  const sessionsListSnapshot = useSessions(s => s)
  const currentSessionId = mainSessionIdOf(sessionsListSnapshot)
  useEffect(() => {
    if (bufferDestination === undefined || bufferDestination.sessionId !== currentSessionId) return
    const frame = requestAnimationFrame(() => {
      if (panels.mode !== 'chat') {
        setMode('chat')
        return
      }
      if (bufferDestination.contextId !== undefined) {
        if (!revealContextBuffer(bufferDestination.contextId)) notify(workspaceText('tabUnavailable'))
      } else {
        const leaves = leafIds(treeRef.current).map(id => findLeaf(treeRef.current, id))
        const exact = leaves.find(leaf => leaf !== undefined && findBuffer(buffersRef.current, leaf.buffer)?.sessionId === currentSessionId
          && findBuffer(buffersRef.current, leaf.buffer)?.kind === 'session')
        const target = exact?.id ?? leaves.find(leaf => leaf?.buffer === SESSION_BUFFER_ID)?.id
        if (target !== undefined) {
          setFocus(target)
          requestAnimationFrame(() => {
            const pane = frameRef.current?.querySelectorAll<HTMLElement>('[data-wm-leaf]')
            Array.from(pane ?? []).find(element => element.dataset.wmLeaf === target)?.focus({ preventScroll: true })
          })
        }
      }
      setBufferDestination(undefined)
    })
    return () => { cancelAnimationFrame(frame) }
  }, [bufferDestination, currentSessionId, notify, panels.mode, revealContextBuffer, setFocus, setMode, workspaceText])
  const [emptyWorkspaceId, setEmptyWorkspaceId] = useState<string | undefined>()
  const [openWorkspaceIds, setOpenWorkspaceIds] = useState(readOpenWorkspaceTabs)
  const workspaceBySession = useMemo(() => {
    const owners = new Map<string, (typeof workspaceSnapshot.items)[number]>()
    for (const workspace of workspaceSnapshot.items) {
      for (const sessionId of workspace.sessionIds) owners.set(sessionId, workspace)
    }
    return owners
  }, [workspaceSnapshot.items])
  const currentRoot = currentSessionId === undefined ? undefined : rootSessionId(currentSessionId, sessionsListSnapshot.byId)
  const activeWorkspace = currentRoot === undefined
    ? workspaceSnapshot.items.find(workspace => workspace.workspaceId === emptyWorkspaceId)
    : workspaceBySession.get(currentRoot)
  const activeWorkspaceId = activeWorkspace?.workspaceId
  const workspaceScope = activeWorkspaceId ?? 'ungrouped'
  const prevWsRef = useRef<string | undefined>(undefined)
  const lastWorkspaceSessions = useRef(new Map<string, string>())
  useEffect(() => {
    if (currentSessionId !== undefined && (currentRoot === undefined || workspaceSnapshot.phase === 'ready')) {
      lastWorkspaceSessions.current.set(workspaceScope, currentSessionId)
    }
  }, [currentRoot, currentSessionId, workspaceScope, workspaceSnapshot.phase])
  const openWorkspaceTabs = useMemo(() => {
    const ids = activeWorkspaceId !== undefined && !openWorkspaceIds.includes(activeWorkspaceId)
      ? [...openWorkspaceIds, activeWorkspaceId]
      : openWorkspaceIds
    const workspaces = new Map<string, (typeof workspaceSnapshot.items)[number]>(
      workspaceSnapshot.items.map(item => [item.workspaceId, item]),
    )
    return ids.flatMap((id) => {
      const workspace = workspaces.get(id)
      return workspace === undefined ? [] : [workspace]
    })
  }, [activeWorkspaceId, openWorkspaceIds, workspaceSnapshot.items])
  useEffect(() => {
    if (workspaceSnapshot.phase !== 'ready') return
    const ids = openWorkspaceTabs.map(workspace => workspace.workspaceId)
    try { localStorage.setItem('dsh.layout.openWorkspaces', JSON.stringify(ids)) } catch (_storageUnavailable) { /* Keep the tabs for this window. */ }
    if (ids.length !== openWorkspaceIds.length || ids.some((id, index) => id !== openWorkspaceIds[index])) {
      setOpenWorkspaceIds(ids)
    }
  }, [openWorkspaceIds, openWorkspaceTabs, workspaceSnapshot.phase])
  const workspaceTitleBySession = useMemo(() => {
    return new Map([...workspaceBySession].map(([sessionId, workspace]) => [sessionId, workspace.title]))
  }, [workspaceBySession])

  // The echo area's resting face: the focused window's buffer (the registry
  // gap fallback mirrors LeafPane's body resolution so the name always
  // matches what the window shows).
  const focusedTitle = useMemo(() => {
    if (focusedId === undefined) return '(none)'
    const leaf = findLeaf(tree, focusedId)
    if (leaf === undefined) return '(none)'
    const b = findBuffer(buffers, leaf.buffer)
    if (b !== undefined) return bufferDisplayTitle(b, sessionsListSnapshot.byId)
    return isSingletonBuffer(leaf.buffer) ? leaf.buffer : 'scratch'
  }, [tree, buffers, focusedId, sessionsListSnapshot.byId])

  const detailsSession = useSessions((s) => {
    const current = mainSessionIdOf(s)
    return current !== undefined && s.byId[current]?.blank === false ? current : undefined
  })
  // Session-switch details close (ported from AppFrame): switching between
  // two real sessions removes the details leaf; a blank or absent selection
  // never triggers it.
  const lastSession = useRef(detailsSession)
  useLayoutEffect(() => {
    if (detailsSession === undefined) return
    if (lastSession.current !== undefined && lastSession.current !== detailsSession) {
      const t = treeRef.current
      if (findLeaf(t, 'details') !== undefined) writeTree(removeLeaf(t, 'details'))
    }
    lastSession.current = detailsSession
  }, [detailsSession, writeTree])

  // Narrow viewports drop the sidebar leaf entirely (simplified port of the
  // AppFrame auto-collapse). The drop persists with the tree (whole-state
  // persistence), so a reload under a transient narrow viewport boots from a
  // sidebar-less tree. The persisted sidebarBootDropped marker marks that
  // boot drop — only the drop sets it, every attach clears it — so
  // re-widening re-attaches a boot-dropped (or mount-present) sidebar while
  // a deliberate user close stays closed.
  const sidebarBootDropped =  wmSnapshot.sidebarBootDropped
  const first = useRef<{ hadSidebar: boolean } | null>(null)
  useLayoutEffect(() => {
    // Heal a loaded tree: renormalize drifted weights. Nothing else — the
    // persisted tree IS the layout (windows are views; a buffer shown in
    // several windows is legitimate and reloads as arranged). An effect, not
    // a render-body write: the store update must land after paint commitment.
    // Once per mount: the loaded tree is the heal subject.
    const healed = normalizeTree(treeRef.current)
    if (healed !== treeRef.current) setTree(healed)
    first.current = { hadSidebar: findLeaf(treeRef.current, WM_LEAF_SIDEBAR) !== undefined }
  }, [])
  useEffect(() => {
    if (expanded) return
    const t = treeRef.current
    const has = findLeaf(t, WM_LEAF_SIDEBAR) !== undefined
    if (viewport < SIDEBAR_NARROW && has) {
      // The drop is the one sidebar removal that poisons the persisted
      // baseline: mark it so a reload can still heal.
      writeTree(removeLeaf(t, WM_LEAF_SIDEBAR))
      setSidebarBootDropped(true)
    } else if (viewport >= SIDEBAR_NARROW && !has && (sidebarBootDropped || first.current?.hadSidebar === true)) {
      const anchor = firstLeafId(t)
      if (anchor !== undefined) {
        // The re-attached sidebar takes its preferred share, not half the
        // anchor (normalizeTree guarantees the sum).
        writeTree(splitLeaf(t, anchor, 'row', 'sidebar', WM_LEAF_SIDEBAR, 'before', [SIDEBAR_REATTACH_WEIGHT, 1 - SIDEBAR_REATTACH_WEIGHT]))
        setSidebarBootDropped(false)
      }
    }
    // Runs on viewport transitions and boot-drop marker changes; the tree is
    // read through the mirror.
  }, [viewport, expanded, writeTree, sidebarBootDropped, setSidebarBootDropped])

  // Track the frame's own box (not the window): rAF-throttled ResizeObserver.
  useEffect(() => {
    const el = frameRef.current
    /* v8 ignore next -- the ref is always attached by effect time: the frame div renders unconditionally. */
    if (el === null) return
    let raf: number | null = null
    const observer = new ResizeObserver(() => {
      raf ??= requestAnimationFrame(() => {
        raf = null
        const width = el.getBoundingClientRect().width
        if (width > 0) setViewport(width)
      })
    })
    observer.observe(el)
    return () => {
      observer.disconnect()
      if (raf !== null) cancelAnimationFrame(raf)
    }
  }, [])

  // Narrow-viewport auto-collapse: the frame owns the breakpoint decision
  // (columns.ts constant, resize-observed viewport); the store's setNarrow
  // flips the sidebar toggle semantics and drops the manual expand override.
  useEffect(() => {
    actions.setNarrow(viewport < SIDEBAR_AUTO_COLLAPSE)
  }, [actions, viewport])

  /** Registry write for a files buffer's navigate-in-place. */
  const navigateBuffer = useCallback((bufferId: string, target: string | undefined) => {
    setBuffers(buffers.map((b) => {
      if (b.id !== bufferId) return b
      const updated: WmBuffer = { id: b.id, kind: b.kind }
      return target === undefined ? updated : { ...updated, path: target }
    }))
  }, [buffers, setBuffers])

  // Pane close and global kill share the same in-flight terminal ownership.
  const pendingTerminalDisposals = useRef(new Set<string>())
  const disposeBeforeRemoving = useCallback(async (sessionId: string, commit: () => void): Promise<void> => {
    if (pendingTerminalDisposals.current.has(sessionId)) return
    pendingTerminalDisposals.current.add(sessionId)
    try {
      await disposeTerminalSession(sessionId)
    } catch (error) {
      notify(error instanceof Error ? error.message : String(error))
      return
    } finally {
      pendingTerminalDisposals.current.delete(sessionId)
    }
    commit()
  }, [disposeTerminalSession, notify])

  /** Kill every view of a buffer only after its terminal disposal succeeds. */
  const killBufferById = useCallback((bufferId: string) => {
    const buf = findBuffer(buffersRef.current, bufferId)
    const commit = (): void => {
      const result = killBuffer({ buffers: buffersRef.current, tree: treeRef.current }, bufferId)
      buffersRef.current = result.buffers
      treeRef.current = result.tree
      setBuffers(result.buffers)
      setTree(result.tree)
      notify(`Killed ${bufferId}`)
    }
    if (buf?.kind === 'terminal' && buf.sessionId !== undefined) {
      void disposeBeforeRemoving(buf.sessionId, commit)
      return
    }
    commit()
  }, [disposeBeforeRemoving, notify, setBuffers, setTree])

  /** Open a files buffer beside the focused leaf (one listing per buffer). */
  const openFilesBuffer = useCallback((target: string | undefined) => {
    const t = treeRef.current
    const anchor = focusRef.current ?? firstLeafId(t)
    if (anchor === undefined) return
    const fresh = freshFilesBuffer()
    if (target !== undefined) fresh.path = target
    setBuffers(ensureBuffer(buffers, fresh))
    const leafId = freshLeafId()
    writeTree(splitLeaf(t, anchor, 'row', fresh.id, leafId))
    setFocus(leafId)
  }, [buffers, setBuffers, setFocus, writeTree])

  const onSplit = useCallback((leafId: string, dir: WmDirection) => {
    const t = treeRef.current
    const leaf = findLeaf(t, leafId)
    if (leaf === undefined) return
    // Emacs C-x 2 / C-x 3: the new window shows the SAME buffer. A buffer
    // is content and a window is a view onto it. A PINNED session buffer
    // clones into a fresh registry entry (same sessionId — one session, two
    // independent windows); the follow-current singleton and every other
    // buffer re-show by id.
    const source = findBuffer(buffersRef.current, leaf.buffer)
    if (source?.kind === 'session' && source.sessionId !== undefined) {
      const clone: WmBuffer = { id: freshId('buffer:session'), kind: 'session', sessionId: source.sessionId }
      setBuffers(ensureBuffer(buffersRef.current, clone))
      writeTree(splitLeaf(t, leafId, dir, clone.id, freshLeafId()))
      notify(dir === 'column' ? 'Split below' : 'Split right')
      return
    }
    writeTree(splitLeaf(t, leafId, dir, leaf.buffer, freshLeafId()))
    notify(dir === 'column' ? 'Split below' : 'Split right')
  }, [notify, setBuffers, writeTree])

  const onClose = useCallback((leafId: string) => {
    const t = treeRef.current
    if (!canClose(t, leafId)) {
      notify('The last window stands')
      return
    }
    const leaf = findLeaf(t, leafId)
    if (leaf === undefined) return
    const buffer = findBuffer(buffersRef.current, leaf.buffer)
    if (buffer?.kind === 'terminal' && buffer.sessionId !== undefined) {
      if (pendingTerminalDisposals.current.has(buffer.sessionId)) return
      const shared = leafIds(t).some((id) => {
        if (id === leafId) return false
        const other = findLeaf(t, id)
        const otherBuffer = other === undefined ? undefined : findBuffer(buffersRef.current, other.buffer)
        return otherBuffer?.kind === 'terminal' && otherBuffer.sessionId === buffer.sessionId
      })
      if (!shared) {
        void disposeBeforeRemoving(buffer.sessionId, () => {
          const current = treeRef.current
          const result = killBuffer({ buffers: buffersRef.current, tree: current }, buffer.id)
          buffersRef.current = result.buffers
          setBuffers(result.buffers)
          const next = findLeaf(current, leafId)?.buffer === buffer.id
            ? removeLeaf(result.tree, leafId) : result.tree
          writeTree(next)
          treeRef.current = next
          notify('Closed window')
        })
        return
      }
    }
    const next = removeLeaf(t, leafId)
    writeTree(next)
    treeRef.current = next
    notify('Closed window')
  }, [disposeBeforeRemoving, notify, setBuffers, writeTree])

  const onFlip = useCallback((leafId: string) => {
    writeTree(flipWithSibling(treeRef.current, leafId))
    notify('Flipped pane')
  }, [notify, writeTree])

  const onMove = useCallback((leafId: string, dir: WmDir) => {
    // Mode-aware i3 move: in tabbing mode the leaf tabs onto the axis
    // neighbor (shade flash on the target); inside a tabbed container it
    // reorders tabs; otherwise the plain swap / move-out runs.
    const result = moveLeafTabbed(treeRef.current, leafId, dir, panels.tabbing)
    if (result.tree === treeRef.current) {
      notify('Nowhere to move')
      return
    }
    writeTree(result.tree)
    if (result.onto !== undefined) {
      // Keep the absorbing pane visible during the shade flash: the moved
      // window waits as its new tab (⌘hjkl or a tab click reaches it).
      flashTabShade(result.onto)
      setFocus(result.onto)
      notify('Tabbed pane')
    } else {
      // i3 focus discipline: focus follows the moved window, so repeated
      // ⌘⇧hjkl presses keep traveling in the direction.
      setFocus(leafId)
      notify('Moved pane')
    }
  }, [flashTabShade, notify, panels.tabbing, setFocus, writeTree])

  const onTidy = useCallback(() => {
    writeTree(tidyTree(treeRef.current))
    actions.setDetails(CONTEXT_DEFAULT)
    setSidebarWidth(SIDEBAR_DEFAULT)
    notify('Tidied panes')
  }, [actions, notify, setSidebarWidth, writeTree])

  // Tabbed-container toggle (⌘⇧E, i3 $mod+e): the focused leaf's nearest
  // multi-child ancestor flips between a tabbed group and a side-by-side /
  // stacked split.
  const onToggleTabbed = useCallback(() => {
    const id = focusRef.current
    if (id === undefined) return
    const next = toggleTabbed(treeRef.current, id)
    if (next === treeRef.current) {
      notify('No container to tab')
      return
    }
    writeTree(next)
    notify('Tabbed container toggled')
  }, [notify, writeTree])

  // Pre-expand tree stash: component-level (a session-scope gesture, not
  // worth a persisted slot) — restore returns the exact prior orientation.
  const preExpandRef = useRef<WmNode | undefined>(undefined)
  const onToggleExpand = useCallback(() => {
    if (preExpandRef.current !== undefined) {
      const restored = preExpandRef.current
      preExpandRef.current = undefined
      setExpanded(false)
      writeTree(restored)
      notify('Restored layout')
      return
    }
    const id = focusRef.current ?? firstLeafId(treeRef.current)
    if (id === undefined) return
    preExpandRef.current = treeRef.current
    setExpanded(true)
    writeTree(keepOnlyLeaf(treeRef.current, id))
    setFocus(id)
    notify('Expanded pane — the button restores the layout')
  }, [notify, setFocus, writeTree])

  const onSplitWeights = useCallback((splitId: string, weights: number[]) => {
    setTree(setWeights(treeRef.current, splitId, weights))
  }, [setTree])
  const onColumnWidth = useCallback((kind: 'sidebar' | 'context', width: number) => {
    const preference = columnPreference(kind, width)
    if (kind === 'context') actions.setDetails(preference)
    else setSidebarWidth(preference)
  }, [actions, setSidebarWidth])

  // Context toggle: the header's right-hand control pops Context into the
  // pinned home context column beside the rightmost window (the right-hand
  // mirror of the workspace sidebar), or takes it back.
  const onContextToggle = useCallback(() => {
    const t = treeRef.current
    const existing = findLeaf(t, WM_LEAF_DETAILS)
    if (existing !== undefined) {
      writeTree(removeLeaf(t, WM_LEAF_DETAILS))
      return
    }
    const anchor = lastLeafId(t)
    if (anchor === undefined) return
    writeTree(splitLeaf(t, anchor, 'row', 'details', WM_LEAF_DETAILS, 'after'))
    setFocus(WM_LEAF_DETAILS)
  }, [setFocus, writeTree])

  // Brand-strip toggle: the same transition ctx.layout.toggleSidebar() runs
  // (remove the sidebar leaf, or re-attach it left of the leftmost leaf);
  // components cannot reach ctx, so the frame performs the identical tree
  // transform through its own write share.
  const onBrandToggle = useCallback(() => {
    const t = treeRef.current
    if (findLeaf(t, WM_LEAF_SIDEBAR) !== undefined) {
      // Deliberate close: leaves the boot-drop marker untouched (a close
      // must stay closed on widen).
      writeTree(removeLeaf(t, WM_LEAF_SIDEBAR))
      return
    }
    const anchor = firstLeafId(t)
    if (anchor !== undefined) {
      writeTree(splitLeaf(t, anchor, 'row', 'sidebar', WM_LEAF_SIDEBAR, 'before'))
      setSidebarBootDropped(false)
    }
  }, [writeTree, setSidebarBootDropped])

  // Sidebar selection = switch-to-buffer in the FOCUSED window (Emacs
  // semantics): when the global current session changes, the focused chat
  // window re-binds to a session buffer pinned to the new current, so it
  // keeps showing what was clicked even if the selection moves again.
  // Every other chat window without a pin keeps following the global
  // provider, and non-chat windows never re-bind.
  const prevCurrentRef = useRef(currentSessionId)
  useEffect(() => {
    const current = currentSessionId
    const prev = prevCurrentRef.current
    prevCurrentRef.current = current
    if (current === undefined || prev === current || (prevWsRef.current !== undefined && prevWsRef.current !== workspaceScope)) return
    const focused = focusRef.current ?? firstLeafId(treeRef.current)
    const focusedLeaf = focused === undefined ? undefined : findLeaf(treeRef.current, focused)
    const focusedBuffer = focusedLeaf === undefined ? undefined : findBuffer(buffersRef.current, focusedLeaf.buffer)
    const focusId = focusedBuffer?.kind === 'session' || focusedBuffer?.kind === 'conversation'
      ? focused
      : lastChatLeafRef.current
    if (focusId === undefined) return
    const leaf = findLeaf(treeRef.current, focusId)
    if (leaf === undefined) return
    const shown = findBuffer(buffersRef.current, leaf.buffer)
    const isChat = shown?.kind === 'session' || shown?.kind === 'conversation'
    if (!isChat) return
    rebindPane(focusId, current)
  }, [currentSessionId, rebindPane, workspaceScope])

  // Switch-buffer candidates: the full roster (singletons + scratch + every
  // registered buffer, any kind); open buffers hint "open", others
  // "new window". One candidate per workspace session rides on top — a chat
  // window can pin itself to any of them (id `buffer:session:<id>`); a
  // registry entry with the same id (an already-pinned pane) is replaced by
  // the titled form.
  const bufferCandidates = useMemo<MinibufferCandidate[]>(() => {
    if (prompt !== 'buffer') return []
    const openIds = new Set(leafIds(tree).map(id => findLeaf(tree, id)?.buffer))
    const contextBuffers = listContextBuffers().filter(tab => !workspaceSnapshot.archivedSessionIds.some(id => id === tab.sessionId))
    const contextByWorkspace = new Map<string | undefined, typeof contextBuffers>()
    for (const tab of contextBuffers) {
      const section = workspaceBySession.get(tab.sessionId)?.workspaceId
      const group = contextByWorkspace.get(section)
      if (group === undefined) contextByWorkspace.set(section, [tab])
      else group.push(tab)
    }
    const addContext = (workspaceId: string | undefined, section: string): void => {
      for (const tab of contextByWorkspace.get(workspaceId) ?? []) {
        candidates.set(tab.id, { id: tab.id, label: tab.title, section, hint: tab.detail, sessionId: tab.sessionId })
      }
    }
    const candidates = new Map<string, MinibufferCandidate>()
    for (const b of bufferRoster(buffers)) {
      candidates.set(b.id, {
        id: b.id,
        label: bufferDisplayTitle(b, sessionsListSnapshot.byId),
        hint: openIds.has(b.id) ? 'open' : 'new window',
      })
    }
    const shownOf = (leafBufferId: string | undefined, sessionId: string): boolean => {
      const b = leafBufferId === undefined ? undefined : findBuffer(buffers, leafBufferId)
      if (b?.kind !== 'session') return false
      return b.sessionId === sessionId || (b.sessionId === undefined && sessionId === currentSessionId)
    }
    const orderedWorkspaces = activeWorkspace === undefined ? workspaceSnapshot.items
      : [activeWorkspace, ...workspaceSnapshot.items.filter(workspace => workspace !== activeWorkspace)]
    for (const w of orderedWorkspaces) {
      for (const sessionId of w.sessionIds) {
        if (workspaceSnapshot.archivedSessionIds.includes(sessionId)) continue
        const id = `buffer:session:${sessionId}`
        const visible = leafIds(tree).some(leafId => shownOf(findLeaf(tree, leafId)?.buffer, sessionId))
        const sessionTitle = sessionsListSnapshot.byId[sessionId]?.displayTitle ?? sessionId
        const workspaceTitle = workspaceTitleBySession.get(sessionId)
        candidates.set(id, {
          id,
          label: sessionTitle,
          ...(workspaceTitle === undefined ? {} : { section: workspaceTitle }),
          hint: visible ? 'open' : 'new window',
        })
      }
      addContext(w.workspaceId, w.title)
    }
    for (const sessionId of sessionsListSnapshot.ids) {
      if (workspaceBySession.has(sessionId) || workspaceSnapshot.archivedSessionIds.includes(sessionId)) continue
      const summary = sessionsListSnapshot.byId[sessionId]
      if (summary === undefined || summary.origin === 'subagent' || (summary.blank && sessionId !== currentSessionId)) continue
      const id = `buffer:session:${sessionId}`
      candidates.set(id, { id, label: summary.displayTitle, section: workspaceText('ungrouped') })
    }
    addContext(undefined, workspaceText('ungrouped'))
    return [...candidates.values()]
  }, [prompt, listContextBuffers, tree, buffers, workspaceSnapshot.items, workspaceSnapshot.archivedSessionIds,
    workspaceTitleBySession, sessionsListSnapshot, activeWorkspace, currentSessionId, workspaceBySession, workspaceText])

  // Kill-buffer candidates (compos C-x k): the focused leaf's buffer leads
  // the list — Enter with an empty query kills it — then every other buffer
  // a leaf shows. Killing a singleton re-homes its leaves (killBuffer).
  const killCandidates = useMemo<MinibufferCandidate[]>(() => {
    const focused = focusedId === undefined ? undefined : findLeaf(tree, focusedId)?.buffer
    const shown: string[] = []
    for (const id of leafIds(tree).map(leafId => findLeaf(tree, leafId)?.buffer)) {
      if (id !== undefined && !shown.includes(id)) shown.push(id)
    }
    const ordered = [
      ...(focused !== undefined ? [focused] : []),
      ...shown.filter(id => id !== focused),
    ]
    return ordered.map((id) => {
      const b = findBuffer(buffers, id)
      const label = b !== undefined ? bufferTitle(b) : id
      const hint = id === focused ? 'current' : undefined
      return { id, label, ...(hint === undefined ? {} : { hint }) }
    })
  }, [tree, buffers, focusedId])

  // Workspace suggestions need session metadata only while the picker is open.
  const workspaceCandidates = useMemo<MinibufferCandidate[]>(() => {
    if (prompt !== 'workspace') return []
    return [...workspaceSnapshot.items.map((w) => {
      const latest = w.sessionIds
        .map(id => sessionsListSnapshot.byId[id])
        .filter(session => session !== undefined)
        .sort((a, b) => b.updatedAt - a.updatedAt)[0]
      const hint = latest?.displayTitle
      return { id: w.workspaceId, label: w.title, ...(hint === undefined ? {} : { hint }) }
    }), { id: 'ungrouped', label: workspaceText('ungrouped') }]
  }, [prompt, workspaceSnapshot.items, sessionsListSnapshot.byId, workspaceText])

  const boardStatus = useSessionStatus(status => panels.mode === 'agent' ? status : EMPTY_BOARD_STATUS)
  const agentBoard = useMemo(() => panels.mode === 'agent'
    ? buildAgentBoard(activeWorkspace, sessionsListSnapshot, boardStatus) : [],
  [panels.mode, activeWorkspace, sessionsListSnapshot, boardStatus])

  const activeWorkspacePath = useMemo(() => {
    const ws = activeWorkspaceId
    return workspaceSnapshot.items.find(w => w.workspaceId === ws)?.path ?? workspaceSnapshot.items[0]?.path
  }, [activeWorkspaceId, workspaceSnapshot.items])

  const onTerminalSessionCreated = useCallback((bufferId: string, sessionId: string) => {
    setBuffers(buffersRef.current.map(b => b.id === bufferId ? { ...b, sessionId } : b))
  }, [setBuffers])

  // Per-workspace arrangements: the window tree (and viewing mode) are
  // workspace facts. Three persistence semantics, all keyed by workspace:
  // (1) mid-workspace edits debounce-save into the workspace's stash, so a
  // refresh restores THAT workspace's latest layout, not the global
  // last-written tree; (2) switching stashes the outgoing snapshot and loads
  // the incoming one; (3) a workspace with no stash gets the clean default
  // (chat + left sidebar + right details), except for the one-time migration
  // which keeps the pre-existing global layout for the first workspace seen.
  const wsSaveTimerRef = useRef<number | null>(null)
  const modeRef = useRef<LayoutMode>(panels.mode)
  modeRef.current = panels.mode
  const widthsRef = useRef({ sidebar: panels.sidebar, details: panels.details })
  widthsRef.current = { sidebar: panels.sidebar, details: panels.details }
  const wsLabelRef = useRef<string>('')
  // Agent-board viewing preferences: part of the per-workspace stash, seeded
  // on switch and saved with it. Component state, not the layout store — the
  // board is a mode-local view, not a panel geometry fact.
  const [boardPrefs, setBoardPrefs] = useState<BoardPrefs>(() => ({ paneWidth: 248 }))
  const zoomBoard = useCallback((id: string | undefined) => { setBoardPrefs(current => ({ ...current, zoomed: id })) }, [])
  const boardPrefsRef = useRef(boardPrefs)
  boardPrefsRef.current = boardPrefs
  // The boot-drop marker is stash state too (see stashWs): mirrored into a ref
  // so the stash callback stays dep-free.
  const sidebarBootDroppedRef = useRef(sidebarBootDropped)
  sidebarBootDroppedRef.current = sidebarBootDropped
  const stashWs = useCallback((target: string): void => {
    try {
      window.localStorage.setItem(`dsh.layout.wm:${target}`, JSON.stringify({
        tree: treeRef.current,
        buffers: buffersRef.current,
        focusedLeafId: focusedIdRef.current,
        sessionId: lastWorkspaceSessions.current.get(target),
        mode: modeRef.current,
        widths: widthsRef.current,
        agentBoard: boardPrefsRef.current,
        // The marker belongs to the stashed tree: a stash captured inside the
        // narrow-drop window must restore as boot-dropped, or the reload's
        // restore would resurrect the drop with no heal path.
        sidebarBootDropped: sidebarBootDroppedRef.current,
        savedAt: Date.now(),
      }))
    } catch { /* private mode */ }
  }, [])
  /**
   * Apply a persisted (possibly legacy) tree + registry pair through the
   * conversation migration: every stash/restore path lands session-buffer
   * state, whatever the snapshot's age.
   */
  const applySnapshot = useCallback((snapTree: WmNode, snapBuffers: WmBuffer[] | undefined) => {
    const migrated = migrateLegacyConversation(ensureSingletons(snapBuffers), snapTree)
    setBuffers(migrated.buffers)
    setTree(migrated.tree)
  }, [setBuffers, setTree])
  useEffect(() => {
    if (workspaceSnapshot.phase !== 'ready') return
    const ws = workspaceScope
    const prev = prevWsRef.current
    if (prev === ws) return
    if (prev !== undefined) stashWs(prev)
    prevWsRef.current = ws
    let parsed: {
      tree?: WmNode
      buffers?: WmBuffer[]
      mode?: LayoutMode
      widths?: { sidebar?: number; details?: number }
      focusedLeafId?: string
      agentBoard?: BoardPrefs
      sidebarBootDropped?: boolean
    } | undefined
    try {
      const raw = window.localStorage.getItem(`dsh.layout.wm:${ws}`)
      const value: unknown = raw === null ? undefined : JSON.parse(raw)
      // A persisted layout is a durable record: only an object carrying a tree is adopted.
      parsed = typeof value === 'object' && value !== null && 'tree' in value ? value as NonNullable<typeof parsed> : undefined
    } catch { parsed = undefined }
    if (parsed?.tree === undefined) {
      // One-time migration: the pre-per-workspace global layout belongs to
      // the first workspace seen, not to no workspace at all.
      let migrated = false
      try { migrated = window.localStorage.getItem('dsh.layout.wm:migrated-v2') === '1' } catch { migrated = true }
      if (!migrated && activeWorkspaceId !== undefined && prev === undefined) {
        stashWs(ws)
        try { window.localStorage.setItem('dsh.layout.wm:migrated-v2', '1') } catch { /* private mode */ }
      } else if (prev !== undefined || migrated) {
        // Clean default for a first-visit workspace: chat + sidebar + details.
        setTree(defaultTree())
        setBuffers([...SINGLETON_BUFFERS])
        setMode('chat')
        setSidebarWidth(SIDEBAR_DEFAULT)
        actions.setDetails(CONTEXT_DEFAULT)
        setBoardPrefs({ paneWidth: 248 })
        setFocus(undefined)
        preExpandRef.current = undefined
        setExpanded(false)
      }
    } else {
      applySnapshot(parsed.tree, parsed.buffers)
      if (parsed.mode !== undefined) setMode(parsed.mode)
      if (typeof parsed.widths?.sidebar === 'number') setSidebarWidth(parsed.widths.sidebar)
      if (typeof parsed.widths?.details === 'number') actions.setDetails(parsed.widths.details)
      if (parsed.agentBoard !== undefined) setBoardPrefs(parsed.agentBoard)
      // The stash's drop marker travels with its tree: restoring a stash
      // captured inside the narrow-drop window marks the absence as
      // boot-dropped so the widen re-attach heals it; a deliberately closed
      // stash restores false and stays closed.
      setSidebarBootDropped(parsed.sidebarBootDropped === true)
      setFocus(typeof parsed.focusedLeafId === 'string' ? parsed.focusedLeafId : undefined)
      preExpandRef.current = undefined
      setExpanded(false)
    }
    const view = workspaceSnapshot.items.find(w => w.workspaceId === ws)
    wsLabelRef.current = view?.title ?? ''
    // Runs on workspace change only; the prev guard makes re-runs no-ops.
  }, [actions, activeWorkspaceId, workspaceScope, workspaceSnapshot.items, workspaceSnapshot.phase, setFocus, setMode,
    setSidebarBootDropped, setSidebarWidth, stashWs, applySnapshot])
  // Mid-workspace edits: debounce-save into the CURRENT workspace's stash, so
  // refresh (not just workspace switches) restores the latest arrangement.
  // Runs after the load effect above; the prev guard there ran first.
  useEffect(() => {
    const ws = workspaceScope
    if (prevWsRef.current !== ws) return
    if (wsSaveTimerRef.current !== null) window.clearTimeout(wsSaveTimerRef.current)
    wsSaveTimerRef.current = window.setTimeout(() => { stashWs(ws) }, 400)
    return () => {
      if (wsSaveTimerRef.current !== null) window.clearTimeout(wsSaveTimerRef.current)
    }
  }, [tree, buffers, focusedLeafId, currentSessionId, panels.mode, panels.sidebar, panels.details, workspaceScope, stashWs])

  // load-theme candidates: the frame palette (compos load-theme), the id as
  // the completion and the color scheme as the hint.
  const themeCandidates = useMemo<MinibufferCandidate[]>(() => (
    themeList().map(t => ({ id: t.id, label: t.id, hint: t.colorScheme }))
  ), [themeList])

  // Layout snapshots: named copies (global, restorable on any workspace) and
  // every workspace's own stash. `dsh.layout.wm:named` maps name -> snapshot.
  const readNamedLayouts = useCallback((): Record<string, { tree?: WmNode; buffers?: WmBuffer[]; mode?: LayoutMode; savedAt?: number }> => {
    try {
      const raw = window.localStorage.getItem('dsh.layout.wm:named')
      type NamedLayouts = Record<string, { tree?: WmNode; buffers?: WmBuffer[]; mode?: LayoutMode; savedAt?: number }>
      const parsed: NamedLayouts = raw === null ? {} : JSON.parse(raw) as NamedLayouts
      return parsed
    } catch { return {} }
  }, [])
  const writeNamedLayout = useCallback((name: string, snapshot: { tree: WmNode; buffers: WmBuffer[]; mode: LayoutMode }): void => {
    try {
      const named = readNamedLayouts()
      named[name] = { ...snapshot, savedAt: Date.now() }
      window.localStorage.setItem('dsh.layout.wm:named', JSON.stringify(named))
    } catch { /* private mode */ }
  }, [readNamedLayouts])
  const readWsStash = useCallback((ws: string): {
    tree?: WmNode
    buffers?: WmBuffer[]
    mode?: LayoutMode
    sessionId?: string
  } | undefined => {
    try {
      const raw = window.localStorage.getItem(`dsh.layout.wm:${ws}`)
      return raw === null ? undefined : JSON.parse(raw) as { tree?: WmNode; buffers?: WmBuffer[]; mode?: LayoutMode; sessionId?: string }
    } catch { return undefined }
  }, [])
  const onOpenWorkspace = useCallback((id: string | undefined) => {
    if (id === activeWorkspaceId) return
    const saved = id === undefined ? undefined : readWsStash(id)?.sessionId
    openWorkspace(id, typeof saved === 'string' ? saved : undefined)
    setEmptyWorkspaceId(id)
  }, [activeWorkspaceId, openWorkspace, readWsStash])
  const onCloseWorkspace = useCallback((id: string) => {
    if (id === activeWorkspaceId) {
      const index = openWorkspaceTabs.findIndex(workspace => workspace.workspaceId === id)
      onOpenWorkspace((openWorkspaceTabs[index + 1] ?? openWorkspaceTabs[index - 1])?.workspaceId)
    }
    setOpenWorkspaceIds(ids => ids.filter(openId => openId !== id))
  }, [activeWorkspaceId, onOpenWorkspace, openWorkspaceTabs])
  const tabGroupCandidates = useMemo<MinibufferCandidate[]>(() => {
    if (prompt !== 'tab-group') return []
    return leafIds(tree).flatMap((id) => {
      if (id === focusedId) return []
      const leaf = findLeaf(tree, id)
      const buffer = leaf === undefined ? undefined : findBuffer(buffers, leaf.buffer)
      return buffer === undefined ? [] : [{ id, label: bufferDisplayTitle(buffer, sessionsListSnapshot.byId) }]
    })
  }, [buffers, focusedId, prompt, sessionsListSnapshot.byId, tree])
  // restore-layout candidates: named layouts first (workspace-independent),
  // then each workspace's own saved arrangement.
  const layoutRestoreCandidates = useMemo<MinibufferCandidate[]>(() => {
    const named = readNamedLayouts()
    const candidates = Object.entries(named)
      .sort((a, b) => (b[1].savedAt ?? 0) - (a[1].savedAt ?? 0))
      .map(([name, snap]) => ({
        id: `named:${name}`,
        label: name,
        hint: snap.savedAt === undefined ? '' : new Date(snap.savedAt).toLocaleString(),
      }))
    for (const w of workspaceSnapshot.items) {
      const stash = readWsStash(w.workspaceId)
      if (stash?.tree !== undefined) {
        candidates.push({ id: `ws:${w.workspaceId}`, label: `${w.title} (workspace)`, hint: stash.mode ?? '' })
      }
    }
    return candidates
  }, [readNamedLayouts, readWsStash, workspaceSnapshot.items])
  // save-layout candidates: existing named copies (an Enter on one overwrites
  // it); a fresh name is free-typed.
  const layoutSaveCandidates = useMemo<MinibufferCandidate[]>(() => (
    Object.entries(readNamedLayouts())
      .sort((a, b) => (b[1].savedAt ?? 0) - (a[1].savedAt ?? 0))
      .map(([name, snap]) => ({
        id: name,
        label: name,
        hint: snap.savedAt === undefined ? '' : new Date(snap.savedAt).toLocaleString(),
      }))
  ), [readNamedLayouts])

  // M-x palette candidates: every registered command, its Emacs name, and
  // its binding as the hint. Execution dispatches the id as a command.
  const commandCandidates = useMemo<MinibufferCandidate[]>(() => (
    COMMANDS.map(c => ({ id: c.command, label: c.name, hint: c.keys }))
  ), [])

  const onMinibufferExecute = useCallback((id: string) => {
    // The prompt mirror still holds the prompt kind (setPrompt(null) has not
    // re-rendered yet) — dispatch on it before the strip closes.
    const kind = promptRef.current
    setPrompt(null)
    if (kind === 'commands') {
      runCommandRef.current(id as WmCommand)
      return
    }
    if (kind === 'themes') {
      loadTheme(id)
      return
    }
    if (kind === 'save-layout') {
      const name = id.trim() === '' ? (wsLabelRef.current || 'workspace') : id.trim()
      writeNamedLayout(name, { tree: treeRef.current, buffers: buffersRef.current, mode: modeRef.current })
      if (activeWorkspaceId !== undefined) stashWs(activeWorkspaceId)
      notify(`Layout saved as "${name}"`)
      return
    }
    if (kind === 'restore-layout') {
      if (id.startsWith('named:')) {
        const name = id.slice('named:'.length)
        const snap = readNamedLayouts()[name]
        if (snap?.tree !== undefined) {
          applySnapshot(snap.tree, snap.buffers)
          if (snap.mode !== undefined) setMode(snap.mode)
          setFocus(undefined)
          preExpandRef.current = undefined
          setExpanded(false)
          notify(`Restored layout "${name}"`)
        }
        return
      }
      if (id.startsWith('ws:')) {
        const wsId = id.slice('ws:'.length)
        const snap = readWsStash(wsId)
        if (snap?.tree !== undefined) {
          applySnapshot(snap.tree, snap.buffers)
          if (snap.mode !== undefined) setMode(snap.mode)
          setFocus(undefined)
          preExpandRef.current = undefined
          setExpanded(false)
          const label = workspaceSnapshot.items.find(w => w.workspaceId === wsId)?.title ?? wsId
          notify(`Restored ${label}'s layout`)
        }
        return
      }
      return
    }
    if (kind === 'kill-buffer') {
      killBufferById(id)
      return
    }
    if (kind === 'workspace') {
      onOpenWorkspace(id === 'ungrouped' ? undefined : id)
      return
    }
    if (kind === 'tab-group') {
      const source = focusRef.current
      if (source !== undefined) writeTree(tabInto(treeRef.current, source, id))
      return
    }
    const context = bufferCandidates.find(candidate => candidate.id === id && candidate.sessionId !== undefined)
    if (context?.sessionId !== undefined) {
      const sessionId = context.sessionId
      if (sessionId !== currentSessionId) openSession(sessionId)
      setBufferDestination({ contextId: id, sessionId })
      return
    }
    if (id.startsWith('buffer:session:')) {
      const sessionId = id.slice('buffer:session:'.length)
      const destination = workspaceBySession.get(sessionId)
      if (destination !== undefined || sessionsListSnapshot.ids.some(id => id === sessionId)) {
        if (sessionId !== currentSessionId) openSession(sessionId)
        setBufferDestination({ sessionId })
        return
      }
    }
    const t = treeRef.current
    // Emacs C-x b: the CURRENT window switches to the buffer — never a
    // split, and a buffer already on screen clones into this window rather
    // than yanking focus across the frame (windows are views).
    const anchor = focusRef.current
    if (anchor === undefined) return
    // Scratch exists once you ask for it (compos: on-demand scratch); a
    // session candidate (`buffer:session:<id>`) ensures its pinned registry
    // entry the same way.
    if (id === SCRATCH_BUFFER_ID) setBuffers(ensureBuffer(buffers, scratchBuffer()))
    if (id.startsWith('buffer:session:')) {
      setBuffers(ensureBuffer(buffers, sessionBuffer(id.slice('buffer:session:'.length))))
    }
    writeTree(swapBuffer(t, anchor, id))
    setFocus(anchor)
  }, [bufferCandidates, buffers, currentSessionId, killBufferById, onOpenWorkspace, openFilesBuffer,
    openSession, sessionsListSnapshot.ids, setBuffers, setFocus, workspaceBySession, writeTree])

  /** Cycle the focused leaf's buffer through the registry order. A singleton
    * shown in another leaf is skipped — swapping it here would duplicate the
    * pane (the placement bug C-x arrows used to grow). */
  const cycleBuffer = useCallback((step: 1 | -1) => {
    const t = treeRef.current
    const anchor = focusRef.current
    if (anchor === undefined) return
    const leaf = findLeaf(t, anchor)
    if (leaf === undefined) return
    if (findBuffer(buffers, leaf.buffer)?.kind === 'details' && cycleContextBuffer(step)) return
    const neighbor = tabNeighborLeaf(t, anchor, step < 0 ? 'left' : 'right')
    if (neighbor !== undefined) {
      setFocus(neighbor)
      return
    }
    // Same registry expansion the C-x b candidates use — the FULL order:
    // buffers are content, windows are views, so a buffer shown in another
    // window stays in the cycle (cloning, not skipping).
    const ids = bufferRoster(buffers).map(b => b.id)
    if (ids.length === 0) return
    const at = ids.indexOf(leaf.buffer)
    const nextId = ids[(at + step + ids.length) % ids.length]
    if (nextId === undefined || nextId === leaf.buffer) return
    writeTree(swapBuffer(t, anchor, nextId))
  }, [buffers, cycleContextBuffer, setFocus, writeTree])

  // The chord command tables, acting on the focused leaf.
  const runCommand = useCallback((command: WmCommand) => {
    setPrefixArmed(undefined)
    switch (command) {
      case 'cancel':
        setPrompt(null)
        restartAbortRef.current?.abort()
        restartAbortRef.current = null
        setRestarting(false)
        notify('Quit')
        return
      case 'switch-buffer':
        setPrompt('buffer')
        return
      case 'm-x':
        setPrompt('commands')
        return
      case 'load-theme':
        setPrompt('themes')
        return
      case 'dump-layout': {
        // Diagnostics: the persisted tree, pretty-printed into *scratch* and
        // swapped into the focused window so the shape is readable in-app.
        const dump = JSON.stringify(treeRef.current, null, 2)
        writeScratch(dump)
        setBuffers(ensureBuffer(buffers, scratchBuffer()))
        const anchor = focusRef.current ?? firstLeafId(treeRef.current)
        if (anchor !== undefined) {
          writeTree(swapBuffer(treeRef.current, anchor, SCRATCH_BUFFER_ID))
          setFocus(anchor)
        }
        // navigator.clipboard is absent outside secure contexts despite its declared type.
        // oxlint-disable-next-line typescript/no-unnecessary-condition
        void navigator.clipboard?.writeText?.(dump).catch(() => {})
        notify('Layout dumped to *scratch*')
        return
      }
      case 'restart-app': {
        // Fire → wait → reload (bridge.ts). The banner marks the waiting
        // mode; the reload replaces the whole page when the host answers.
        setRestarting(true)
        requestHarnessRestart()
        const controller = new AbortController()
        restartAbortRef.current = controller
        void waitAndReload(controller.signal).then(() => { setRestarting(false) })
        return
      }
      case 'switch-workspace':
        setPrompt('workspace')
        return
      case 'new-workspace':
      case 'new-session':
      case 'search-sessions': {
        const modal = Array.from(document.querySelectorAll<HTMLElement>(modalSelector)).at(-1)
        const result = resolveNavigationCommand(command, document.activeElement,
          modal === undefined ? null : modal.dataset.shortcutModal ?? 'other')
        if (result.status === 'blocked') notify(result.reason)
        if (result.status !== 'handled') return
        setMode('chat')
        if (command !== 'new-session') {
          const layout = treeRef.current
          const sidebar = findFirstLeaf(layout, bufferId => bufferId === 'sidebar')
          if (sidebar !== undefined) setFocus(sidebar.id)
          else {
            const anchor = firstLeafId(layout)
            if (anchor !== undefined) {
              const id = findLeaf(layout, WM_LEAF_SIDEBAR) === undefined ? WM_LEAF_SIDEBAR : freshId('sidebar')
              writeTree(splitLeaf(layout, anchor, 'row', 'sidebar', id, 'before', [SIDEBAR_REATTACH_WEIGHT, 1 - SIDEBAR_REATTACH_WEIGHT]))
              setSidebarBootDropped(false)
              setFocus(id)
            }
          }
          if (panels.sidebar === 0) setSidebarWidth(SIDEBAR_DEFAULT)
          if (panels.narrow && !panels.narrowExpanded) actions.toggleSidebar()
        }
        result.run()
        return
      }
      case 'find-file':
        setPrompt('find-file')
        return
      case 'search-chat':
        requestChatSearch(frameRef.current, null)
        return
      case 'kill-buffer':
        setPrompt('kill-buffer')
        return
      case 'dired': {
        // The host home directory: list without a path.
        void listDirectory(undefined, { includeFiles: true }).then((listing) => { openFilesBuffer(listing.path) })
        return
      }
      case 'term': {
        // Emacs M-x term: open a terminal buffer in its own window beside
        // the focused one. The buffer starts WITHOUT a session id — the
        // terminal view spawns the PTY itself once fonts have settled, so
        // the shell is born at the true pane size (no startup SIGWINCH,
        // no multi-line-prompt redraw garble). The leaf must reference the
        // registry entry by id — an unregistered id falls back to scratch.
        {
          const t = treeRef.current
          const anchor = focusRef.current ?? firstLeafId(t)
          if (anchor === undefined) return
          const leafId = freshLeafId()
          const bufferId = freshId('buffer:term')
          setBuffers(ensureBuffer(buffers, { id: bufferId, kind: 'terminal' }))
          writeTree(splitLeaf(t, anchor, 'row', bufferId, leafId))
          setFocus(leafId)
        }
        return
      }
      case 'webcam': {
        // M-x webcam (C-x v): open the shared webcam buffer beside the
        // focused pane. The fixed id is the design — one camera capture
        // behind every pane showing `buffer:webcam`, so a second open
        // splits the same feed instead of starting a second camera. The
        // view attaches to the shared engine when it mounts.
        {
          const t = treeRef.current
          const anchor = focusRef.current ?? firstLeafId(t)
          if (anchor === undefined) return
          const leafId = freshLeafId()
          setBuffers(ensureBuffer(buffers, webcamBuffer()))
          writeTree(splitLeaf(t, anchor, 'row', WEBCAM_BUFFER_ID, leafId))
          setFocus(leafId)
        }
        return
      }
      case 'webcam-stop': {
        // M-x webcam-stop: kill the shared webcam buffer wherever it shows.
        // Every pane showing it unmounts, the view cleanup releases the last
        // engine lease, and the camera capture stops — the acceptance signal
        // is the menu-bar camera light going dark.
        killBufferById(WEBCAM_BUFFER_ID)
        return
      }
      case 'tidy-panes': {
        writeTree(tidyTree(treeRef.current))
        actions.setDetails(CONTEXT_DEFAULT)
        setSidebarWidth(SIDEBAR_DEFAULT)
        notify('Tidied panes')
        return
      }
      case 'flip-pane': {
        const id = focusRef.current
        if (id !== undefined) {
          writeTree(flipWithSibling(treeRef.current, id))
          notify('Flipped pane')
        }
        return
      }
      case 'move-window-left':
      case 'move-window-right':
      case 'move-window-up':
      case 'move-window-down': {
        // The chords ride the same mode-aware move as the mode-line chevrons
        // (tabbing mode tabs onto the neighbor; tabbed containers reorder).
        const id = focusRef.current
        if (id === undefined) return
        onMove(id, command.slice('move-window-'.length) as WmDir)
        return
      }
      case 'focus-left':
      case 'focus-right':
      case 'focus-up':
      case 'focus-down': {
        // i3-style directional focus: the nearest leaf whose center lies in
        // the direction of travel (see focusDirection).
        const id = focusRef.current ?? firstLeafId(treeRef.current)
        if (id === undefined) return
        const dir = command.slice('focus-'.length) as WmDir
        // i3 tabbed-container focus: cycle the tab order within the stack
        // first; at the container's edge fall through to geometric focus.
        const tabNeighbor = tabNeighborLeaf(treeRef.current, id, dir)
        if (tabNeighbor !== undefined) {
          setFocus(tabNeighbor)
          return
        }
        const target = focusDirection(treeRef.current, id, dir)
        if (target !== undefined) setFocus(target)
        return
      }
      case 'toggle-tabbed':
        onToggleTabbed()
        return
      case 'multi-cursor': {
        // The broadcast state lives in ui-terminal's store; the frame only
        // raises the toggle event (same seam as the c0ntext open-map event).
        window.dispatchEvent(new CustomEvent('ui-terminal:toggle-broadcast'))
        return
      }
      case 'restore-layout':
        setPrompt('restore-layout')
        return
      case 'save-layout': {
        // Flush the workspace stash now (the debounced save would land in
        // 400ms), then prompt for an optional named copy.
        if (activeWorkspaceId !== undefined) stashWs(activeWorkspaceId)
        setPrompt('save-layout')
        return
      }
      case 'save-scratch':
        setScratchFlushTick(tick => tick + 1)
        notify('Wrote *scratch*')
        return
      case 'reset-layout':
        writeTree(defaultTree())
        notify('Layout reset')
        return
      case 'winner-undo': {
        const prev = historyRef.current.pop()
        if (prev === undefined) return
        futureRef.current.push(treeRef.current)
        setTree(prev)
        notify('Undo')
        return
      }
      case 'winner-redo': {
        const next = futureRef.current.pop()
        if (next === undefined) return
        historyRef.current.push(treeRef.current)
        setTree(next)
        notify('Redo')
        return
      }
      case 'previous-buffer':
        cycleBuffer(-1)
        return
      case 'next-buffer':
        cycleBuffer(1)
        return
      case 'previous-tab':
      case 'next-tab': {
        const id = focusRef.current
        if (id === undefined) return
        const step = command === 'previous-tab' ? -1 : 1
        if (findLeaf(treeRef.current, id)?.buffer === 'details' && cycleContextBuffer(step)) return
        const next = cycleLeafTab(treeRef.current, id, step)
        if (next !== undefined) setFocus(next)
        return
      }
      case 'move-to-tab-group':
      case 'split-out-tab': {
        const id = focusRef.current
        if (id === undefined) return
        const layout = treeRef.current
        const split = command === 'split-out-tab'
        if (findLeaf(layout, id)?.buffer === 'details') {
          if (!groupContextBuffer(split)) notify(workspaceText(split ? 'noSplit' : 'noGroup'))
          return
        }
        if (split) {
          const next = splitOutLeaf(layout, id)
          if (next !== layout) writeTree(next)
          else notify(workspaceText('noSplit'))
        } else if (leafIds(layout).length > 1) setPrompt('tab-group')
        else notify(workspaceText('noGroup'))
        return
      }
      case 'split-below':
      case 'split-right': {
        const id = focusRef.current
        if (id !== undefined) onSplit(id, command === 'split-below' ? 'column' : 'row')
        return
      }
      case 'close':
        if (focusRef.current !== undefined) onClose(focusRef.current)
        return
      case 'single': {
        // C-x 1 rides the toggle: expanding stashes the pre-expand tree, so
        // a second C-x 1 (or the header button) restores it.
        onToggleExpandRef.current()
        return
      }
      case 'other-window': {
        const ids = leafIds(treeRef.current)
        const current = ids.indexOf(focusRef.current ?? '')
        const next = ids[(current + 1) % Math.max(ids.length, 1)]
        if (next !== undefined) setFocus(next)
        return
      }
    }
  }, [buffers, cycleBuffer, cycleContextBuffer, groupContextBuffer, listDirectory, loadTheme,
    notify, onClose, onMove, onSplit, onToggleTabbed,
    actions, panels.narrow, panels.narrowExpanded, panels.sidebar, resolveNavigationCommand, sessionsListSnapshot, setBuffers,
    setFocus, setMode, setSidebarBootDropped, setSidebarWidth, setTree, writeScratch, writeTree, stashWs, activeWorkspaceId, workspaceText])
  // The minibuffer's execute callback precedes this declaration; the mirror
  // lets it dispatch palette picks without a dependency cycle.
  const runCommandRef = useRef(runCommand)
  runCommandRef.current = runCommand
  const onToggleExpandRef = useRef(onToggleExpand)
  onToggleExpandRef.current = onToggleExpand
  // An open restart wait aborts when the user cancels (C-g): the page stays.
  const restartAbortRef = useRef<AbortController | null>(null)

  // Global chord listener: capture phase, installed while mounted. Chords
  // fire EVERYWHERE — including text fields (Emacs: the keyboard belongs to
  // the command loop; on macOS Ctrl+X has no native meaning in a text field,
  // and while a prefix is armed the following keystroke is consumed, never
  // inserted). Two carve-outs: an open minibuffer/ido prompt owns its own
  // keys (its input handles navigation and cancel), and a bare Escape with
  // nothing armed stays the app's own key (blur/dismiss) — never a chord.
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (promptRef.current !== null) {
        // The minibuffer's input owns navigation; bare keys fall through.
        if (e.key === 'Escape' || (e.ctrlKey && (e.key === 'g' || e.key === 'G'))) {
          e.preventDefault()
          runCommand('cancel')
          return
        }
        // Alt-only letter chords never mean text entry while a prompt is
        // open (an M-x re-open, or the Option-symbol a macOS layout
        // produces): consume them so the produced character cannot leak
        // into the filter. Arrow and bare keys keep their native motion.
        if (e.altKey && !e.ctrlKey && !e.metaKey && e.code.startsWith('Key')) {
          e.preventDefault()
        }
        return
      }
      if (e.defaultPrevented || e.isComposing) return
      const target = e.target instanceof Element ? e.target : null
      const searchOwnsInput = target?.closest('[data-chat-search]') != null
      if (searchOwnsInput && e.ctrlKey && !e.metaKey && !e.altKey && e.key.toLowerCase() === 'g') return
      if (e.key === 'Escape' && prefixRef.current === undefined) return
      // Bare modifier down-strokes (the Control↓ that STARTS the next
      // chord's second keystroke) never touch the armed prefix: real
      // keyboards send them between the two keystrokes of C-x C-f, and
      // treating them as unbound disarmed the prefix mid-chord.
      if (e.key === 'Control' || e.key === 'Shift' || e.key === 'Alt' || e.key === 'Meta') return
      const result = parseChord(e, prefixRef.current)
      if (result === null) {
        // An unbound key while armed kills the pending chord — and is
        // consumed (never inserted into whatever field has focus).
        if (prefixRef.current !== undefined) {
          e.preventDefault()
          setPrefixArmed(undefined)
        }
        return
      }
      if ('command' in result && result.command === 'search-chat') {
        setPrefixArmed(undefined)
        if (searchOwnsInput && prefixRef.current === undefined) return
        if (requestChatSearch(frameRef.current, target)) e.preventDefault()
        return
      }
      e.preventDefault()
      if ('prefix' in result) {
        setPrefixArmed(result.prefix)
        return
      }
      runCommand(result.command)
    }
    window.addEventListener('keydown', onKey, true)
    const onGuestShortcut = (event: Event): void => {
      if (!(event instanceof CustomEvent) || !(event.target instanceof HTMLElement) || promptRef.current !== null
        || !event.target.hasAttribute('data-native-browser-viewport') || document.querySelector('[data-shortcut-modal]') !== null) return
      const command: unknown = event.detail
      if (command === 'previous-tab' || command === 'next-tab') {
        cycleContextBuffer(command === 'previous-tab' ? -1 : 1)
      } else if (command === 'm-x' || command === 'switch-buffer' || command === 'switch-workspace') {
        runCommand(command)
      }
    }
    window.addEventListener('dsh-native-browser-shortcut', onGuestShortcut)
    return () => {
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener('dsh-native-browser-shortcut', onGuestShortcut)
    }
  }, [cycleContextBuffer, runCommand])

  // The sidebar leaf's owner props keep the layout store's concession state:
  // a 0 preference renders the collapsed rail at its contract width. The open
  // column is viewport-proportional: an untouched preference takes 18% of the
  // frame; a dragged preference (any other store value) is honored in px but
  // re-clamped into [SIDEBAR_MIN, 20% of the frame], so the column never
  // exceeds a fifth of the window and the buffer area keeps the rest.
  const shareMax = Math.max(SIDEBAR_MIN, Math.round(viewport * SIDEBAR_SHARE_MAX))
  const shareTarget = clampWidth(Math.round(viewport * SIDEBAR_SHARE), SIDEBAR_MIN, shareMax)
  const sidebarPaneWidth = (preference: number): number =>
    preference === 0 ? SIDEBAR_COLLAPSED : preference === SIDEBAR_DEFAULT ? shareTarget : Math.min(columnPreference('sidebar', preference), shareMax)
  const sidebarOwner: SidebarOwnerProps & { brandInFrame: true } = {
    // Narrow viewport auto-collapses to the rail (the store's documented
    // setNarrow/narrowExpanded contract); the manual override re-expands over
    // the squeezed center without rewriting the width preference.
    collapsed: panels.sidebar === 0 || (panels.narrow && !panels.narrowExpanded),
    width: sidebarPaneWidth(panels.sidebar),
    brandInFrame: true,
    workspaceScopeId: activeWorkspaceId,
    scopeSessionId: (() => {
      const active = focusedId === undefined ? undefined : findLeaf(tree, focusedId)
      const activeBuffer = active === undefined ? undefined : findBuffer(buffers, active.buffer)
      if (activeBuffer?.kind === 'session' && activeBuffer.sessionId !== undefined) return activeBuffer.sessionId
      if (activeBuffer?.kind === 'session' || activeBuffer?.kind === 'conversation') return currentSessionId
      const lastChat = lastChatLeafRef.current === undefined ? undefined : findLeaf(tree, lastChatLeafRef.current)
      const lastBuffer = lastChat === undefined ? undefined : findBuffer(buffers, lastChat.buffer)
      return lastBuffer?.kind === 'session' && lastBuffer.sessionId !== undefined
        ? lastBuffer.sessionId
        : currentSessionId
    })(),
  }

  // The c0ntext sidebar column's px width: starts at CONTEXT_DEFAULT (natural content width 552px)
  // so internal elements fit comfortably with extra breathing room and no horizontal scrollbar.
  // A manually dragged preference is honored in px and clamped into [CONTEXT_MIN, CONTEXT_MAX].
  const contextWidth = contextPaneWidth(panels.details)

  // The right panel is a buffer like any other: its surface stays mounted in
  // one host for the frame's lifetime and fills whichever window shows it, at
  // that window's width. No window reserves space for it. While no window
  // shows it the host is parked in a hidden element inside the frame: the
  // surface's components look their elements up through `document`, so the
  // host must stay connected, and the portal renders only once it is.
  const rightbarParkRef = useRef<HTMLDivElement | null>(null)
  const [rightbarParked, setRightbarParked] = useState(false)
  const [rightbarHost] = useState(() => {
    const el = document.createElement('div')
    el.className = css.rightbarHost ?? ''
    return el
  })
  const parkRightbar = useCallback(() => { rightbarParkRef.current?.append(rightbarHost) }, [rightbarHost])
  useLayoutEffect(() => {
    if (!rightbarHost.isConnected) parkRightbar()
    setRightbarParked(true)
  }, [rightbarHost, parkRightbar])
  const rightbarDock = useMemo<RightbarDockShare>(() => ({
    host: rightbarHost,
    park: parkRightbar,
    onShown: expandRightPanel,
  }), [rightbarHost, parkRightbar, expandRightPanel])

  const filesShared: FilesBufferShared = {
    listDirectory,
    openPath,
    onNavigate: navigateBuffer,
    onKill: killBufferById,
  }
  // Conversation-visible window count: chat windows beyond the first flip
  // per-pane affordances on in the conversation surface (owner props).
  const layoutSpan: 'single' | 'multi' = useMemo(() => {
    let chat = 0
    for (const leafId of leafIds(tree)) {
      const leaf = findLeaf(tree, leafId)
      if (leaf === undefined) continue
      const b = findBuffer(buffers, leaf.buffer)
      if (b?.kind === 'session' || b?.kind === 'conversation' || leaf.buffer === 'conversation') chat += 1
    }
    return chat > 1 ? 'multi' : 'single'
  }, [tree, buffers])
  const scratchShared: ScratchBufferShared = {
    text: scratchText,
    onWrite: writeScratch,
    flushTick: scratchFlushTick,
  }
  const renderProps: NodeRenderProps = {
    tree,
    mainSessionId: currentSessionId,
    focusedId,
    buffers,
    renderSlot,
    sidebarOwner,
    contextWidth,
    rightbarDock,
    dockMain,
    tabShade,
    scratch: scratchShared,
    files: filesShared,
    readTextFile,
    mediaUrl,
    onFocus: setFocus,
    onSplit,
    onClose,
    onFlip,
    onMove,
    onToggleExpand,
    expanded,
    onTidy,
    onSplitWeights,
    onColumnWidth,
    resolveColumnWidth: (kind, width) => kind === 'context' ? contextPaneWidth(columnPreference(kind, width)) : sidebarPaneWidth(columnPreference(kind, width)),
    workspacePath: activeWorkspacePath,
    sessionsById: sessionsListSnapshot.byId,
    layoutSpan,
    rebindPane: rebindPane,
    onTerminalSessionCreated,
  }

  return (
    <div ref={frameRef} className={css.frame} data-app-frame=""
      onPointerDown={(event) => {
        const leaf = event.target instanceof Element ? event.target.closest<HTMLElement>('[data-wm-leaf]') : null
        if (leaf?.dataset.wmLeaf !== undefined && event.currentTarget.contains(leaf)) setFocus(leaf.dataset.wmLeaf)
      }}>
      <div className={css.brandRow}>
        <BrandWordmark size={22} markSize={24} />
        <button
          type="button"
          className={css.brandToggle}
          aria-label="Toggle workspace sidebar"
          title="Toggle workspace sidebar"
          onClick={onBrandToggle}
        >
          <IconPanelLeftOutlineMedium size={18} />
        </button>
        {renderSlot('shell.topbar.left', {})}
        <div className={css.modeSwitch} role="tablist" aria-label="Layout mode">
          {(['agent', 'chat'] as const).map(m => (
            <button
              key={m}
              type="button"
              role="tab"
              aria-selected={panels.mode === m || undefined}
              className={css.modeTab}
              data-active={panels.mode === m || undefined}
              onClick={() => { actions.setMode(m) }}
            >
              {/* "Agents", not "Orchestrator": the mode is the tiled
                  multi-session launcher; the conversation-view ring owns the
                  Orchestrator tab (ui-orchestrator) and the name with it. */}
              {m === 'agent' ? 'Agents' : 'Chat'}
            </button>
          ))}
        </div>
        {/* The right-edge chrome cluster: the context toggle leads the same
            40px button row as the notification/account stand-ins (it used to
            float mid-header after the centered mode switch). */}
        <div className={css.topbarRight}>
          <button
            type="button"
            className={css.brandToggle}
            aria-label="Toggle context panel"
            title="Toggle context panel"
            data-active={findLeaf(tree, WM_LEAF_DETAILS) !== undefined || undefined}
            onClick={onContextToggle}
          >
            <ContextIcon />
          </button>
          {renderSlot('shell.topbar.right', {})}
        </div>
      </div>
      <WorkspaceTabs workspaces={openWorkspaceTabs} activeId={activeWorkspaceId} t={workspaceText}
        onSelect={onOpenWorkspace} onClose={onCloseWorkspace} onOpen={() => { setPrompt('workspace') }} />
      <div className={css.treeArea}>
        {chatVisited && (
          <div ref={chatModeRef} className={css.chatMode} aria-hidden={agentsVisible || undefined}>
            <NodeView {...renderProps} node={tree} />
          </div>
        )}
        {Array.from(mainPaneHosts, ([leafId, host]) => createPortal(
          <MainPane usePanelInfo={usePanelInfo} renderSlot={renderSlot} />, host, leafId,
        ))}
        {agentsVisible && (
          <AgentGrid
            key={activeWorkspaceId ?? ''}
            workspace={activeWorkspace}
            loading={workspaceSnapshot.phase === 'pending' || sessionsListSnapshot.phase === 'pending'}
            tiles={agentBoard}
            paneWidth={boardPrefs.paneWidth}
            zoomed={boardPrefs.zoomed}
            onZoom={zoomBoard}
            onResize={(paneWidth) => { setBoardPrefs(current => ({ ...current, paneWidth })) }}
            currentSessionId={currentSessionId}
            onOpen={(sessionId) => { openSession(sessionId); setMode('chat') }}
            onInterrupt={interruptSession}
            onPrompt={promptSession}
            t={agentBoardText}
          />
        )}
      </div>
      {prompt === 'find-file' && (() => {
        // Emacs C-x C-f over the workspace: the ido prompt seeds at the
        // focused session's directory (its cwd IS the workspace), falling
        // back to the host home.
        const currentId = currentSessionId
        const cwd = currentId === undefined ? undefined : sessionsListSnapshot.byId[currentId]?.cwd
        return (
          <IdoFind
            initialDir={cwd}
            listDirectory={listDirectory}
            onOpenFile={(path) => { setPrompt(null); void openPath(path) }}
            onOpen={(dir) => { setPrompt(null); openFilesBuffer(dir) }}
            onCancel={() => { setPrompt(null) }}
          />
        )
      })()}
      {prompt !== null && prompt !== 'find-file' && (
        <Minibuffer
          // Remount per prompt kind: the component owns its query state, and
          // a kind switch must start the new prompt from an empty filter
          // (a stale query filtered the theme list to nothing).
          key={prompt}
          prompt={prompt === 'buffer' ? workspaceText('switchBuffer')
            : prompt === 'workspace' ? workspaceText('switchWorkspace')
              : prompt === 'tab-group' ? workspaceText('moveToGroup')
                : prompt === 'commands' ? 'M-x'
                  : prompt === 'themes' ? 'Load theme'
                    : prompt === 'save-layout' ? 'Save layout as'
                      : prompt === 'restore-layout' ? 'Restore layout'
                        : 'Kill buffer'}
          candidates={prompt === 'buffer' ? bufferCandidates
            : prompt === 'workspace' ? workspaceCandidates
              : prompt === 'tab-group' ? tabGroupCandidates
                : prompt === 'commands' ? commandCandidates
                  : prompt === 'themes' ? themeCandidates
                    : prompt === 'save-layout' ? layoutSaveCandidates
                      : prompt === 'restore-layout' ? layoutRestoreCandidates
                        : killCandidates}
          onExecute={onMinibufferExecute}
          onPreview={prompt === 'themes' ? previewTheme : undefined}
          freeEntry={prompt === 'save-layout'}
          initialQuery={prompt === 'save-layout' ? wsLabelRef.current : ''}
          onCancel={() => { setPrompt(null) }}
        />
      )}
      {restarting && (
        <div className={css.whichKey} aria-hidden>
          <span className={css.prefixIndicator}>Restarting — waiting for the host…</span>
        </div>
      )}
      {prefixArmed !== undefined && (
        <div className={css.whichKey} aria-hidden>
          {/* The armed chord itself echoes in the echo area; this popup
              carries only the completions. */}
          <ul className={css.whichKeyList}>
            {PREFIX_HINTS[prefixArmed].map(h => (
              <li key={h.keys}>
                <span className={css.whichKeyKeys}>{h.keys}</span>
                <span className={css.whichKeyLabel}>{h.label}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      <div className={css.bottomLayer} data-shell-bottom>
        {renderSlot('shell.bottom', {})}
      </div>
      <StatusLine
        prefix={prefixArmed}
        message={echo}
        bufferTitle={focusedTitle}
        windowCount={leafIds(tree).length}
      />
      <div className={css.overlayLayer} data-shell-overlay>
        {renderSlot('shell.overlay', {})}
      </div>
      <div ref={rightbarParkRef} className={css.rightbarPark} aria-hidden data-rightbar-park />
      {rightbarParked && createPortal(
        <RightbarSurface host={rightbarHost} initialWidth={contextWidth} viewportWidth={viewport} renderSlot={renderSlot} />,
        rightbarHost,
      )}
    </div>
  )
}
