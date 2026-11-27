/** Live Agent board derived from the selected Workspace and the Session catalog. */
import { useEffect, useRef, useState } from 'react'
import type { CSSProperties } from 'react'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionPendingInteractionBase } from '@deepseek-ai/dsh-client-ui-session/client'
import type { WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/types'
import type { Translate } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-agent/types'
import type { agentBoardEn } from './agent-board-locales.ts'
import css from './WmFrame.module.css'

/** Translator for the board's copy. */
export type AgentBoardTranslate = Translate<keyof typeof agentBoardEn>
type Catalog = SessionListState['byId']
type BoardStatus = ReadonlyMap<SessionId, {
  readonly pendingInteraction: SessionPendingInteractionBase | undefined
  readonly completionUnread: boolean
}>
type AgentStatus = 'running' | 'pending' | 'done' | 'idle'

/** One workspace-scoped agent tile. */
interface AgentTile {
  readonly id: SessionId
  readonly title: string
  readonly parentTitle: string | undefined
  readonly status: AgentStatus
  readonly running: boolean
  readonly active: boolean
  readonly model: string | undefined
  readonly updatedAt: number
  readonly rootId: SessionId
}

/**
 * Resolve a Session to its top-level ancestor. Missing parents and cycles establish no ownership.
 * @param id - Session whose workspace ownership is needed.
 * @param catalog - catalog containing roots and child lineage.
 * @returns the root id, or undefined if lineage is incomplete.
 */
export function rootSessionId(id: SessionId, catalog: Catalog): SessionId | undefined {
  const seen = new Set<SessionId>()
  let current = catalog[id]
  while (current?.origin === 'subagent') {
    if (seen.has(current.id) || current.parentId === undefined) return undefined
    seen.add(current.id)
    current = catalog[current.parentId]
  }
  return current?.id
}

/**
 * Project live and idle tiles using root membership, not child cwd or Session retention.
 * @param workspace - current workspace, whose Session membership is authoritative.
 * @param list - Session catalog and projected model metadata.
 * @param status - live running, waiting, and completed observations.
 * @returns tiles from this workspace only, with active tiles ordered first.
 */
export function buildAgentBoard(workspace: WorkspaceView | undefined, list: SessionListState, status: BoardStatus): AgentTile[] {
  if (workspace === undefined) return []
  const owned = new Set(workspace.sessionIds)
  const rows: AgentTile[] = []
  for (const session of Object.values(list.byId)) {
    const rootId = rootSessionId(session.id, list.byId)
    if (rootId === undefined || !owned.has(rootId)) continue
    const live = status.get(session.id)
    const running = session.running
    const pending = live?.pendingInteraction !== undefined
    const selection = list.projectionsBySession[session.id]?.values.modelSelection ?? session.projectionValues?.modelSelection
    const model = selection?.next ?? selection?.lastUsed
    rows.push({
      id: session.id,
      title: session.displayTitle,
      parentTitle: session.parentId === undefined ? undefined : list.byId[session.parentId]?.displayTitle,
      status: pending ? 'pending' : running ? 'running' : live?.completionUnread === true ? 'done' : 'idle',
      running,
      active: pending || running,
      model: model === undefined || model === null ? undefined : `${model.provider}/${model.model}`,
      updatedAt: session.updatedAt,
      rootId,
    })
  }
  return rows.sort((left, right) => Number(right.active) - Number(left.active)
    || right.updatedAt - left.updatedAt || left.id.localeCompare(right.id))
}

/** Local interaction state only; one outstanding invocation per pane action. */
function usePaneAction() {
  const inFlight = useRef(false)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState<string>()
  const run = async (operation: () => Promise<void>): Promise<void> => {
    if (inFlight.current) return
    inFlight.current = true
    setPending(true)
    setError(undefined)
    try {
      await operation()
    } catch (failure: unknown) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      inFlight.current = false
      setPending(false)
    }
  }
  return { pending, error, run }
}

interface AgentGridProps {
  readonly workspace: WorkspaceView | undefined
  readonly loading: boolean
  readonly tiles: readonly AgentTile[]
  readonly currentSessionId: SessionId | undefined
  readonly paneWidth: number
  readonly zoomed: string | undefined
  readonly onZoom: (id: string | undefined) => void
  readonly onResize: (paneWidth: number) => void
  readonly onOpen: (id: SessionId) => void
  readonly onInterrupt: (id: SessionId) => Promise<void>
  readonly onPrompt: (id: SessionId, text: string, mode: 'queue' | 'steer') => Promise<void>
  readonly t: AgentBoardTranslate
}

function SessionTile({ tile, grid, zoomed }: { tile: AgentTile; grid: AgentGridProps; zoomed: boolean }) {
  const { t } = grid
  const [draft, setDraft] = useState('')
  const prompt = usePaneAction()
  const interrupt = usePaneAction()
  return (
    <article className={css.agentPane} data-agent-session-id={tile.id} data-status={tile.status}
      data-nested={tile.rootId !== tile.id || undefined} data-zoomed={zoomed || undefined}
      data-current={tile.id === grid.currentSessionId || undefined}>
      <div className={css.agentPaneHead}>
        <span className={css.agentStatusDot} aria-hidden="true" />
        <button type="button" className={css.agentPaneTitle} title={tile.title} onClick={() => { grid.onOpen(tile.id) }}>{tile.title}</button>
      </div>
      <div className={css.agentPaneDetails}>
        <span>{t(tile.status)}</span>
        {tile.parentTitle !== undefined && <span className={css.agentLineage}>{t('subagentOf', { title: tile.parentTitle })}</span>}
        {tile.model !== undefined && <span className={css.agentPaneModel} title={tile.model}>{tile.model.split('/').at(-1)}</span>}
        {tile.updatedAt > 0 && <time dateTime={new Date(tile.updatedAt).toISOString()}>{t('lastUpdate', { time: new Date(tile.updatedAt).toLocaleTimeString() })}</time>}
      </div>
      <div className={css.agentPaneFoot}>
        <button type="button" className={css.agentPaneAction} onClick={() => { grid.onZoom(zoomed ? undefined : tile.id) }}>{t(zoomed ? 'unzoom' : 'zoom')}</button>
        {tile.active && <button type="button" className={css.agentPaneStop} disabled={interrupt.pending}
          onClick={() => { void interrupt.run(() => grid.onInterrupt(tile.id)) }}>{t('stop')}</button>}
      </div>
      {zoomed && <form onSubmit={(event) => {
        event.preventDefault()
        const text = draft.trim()
        if (text === '') return
        void prompt.run(async () => {
          await grid.onPrompt(tile.id, text, tile.active ? 'steer' : 'queue')
          setDraft(current => current === draft ? '' : current)
        })
      }}>
        <input className={css.agentPaneInput} value={draft} aria-busy={prompt.pending}
          placeholder={t(tile.active ? 'steer' : 'ask')} aria-label={t('prompt', { title: tile.title })}
          onChange={(event) => { setDraft(event.target.value) }} />
      </form>}
      {prompt.error !== undefined && <span role="alert">{prompt.error}</span>}
      {interrupt.error !== undefined && <span role="alert">{interrupt.error}</span>}
    </article>
  )
}

/**
 * Render this workspace's active agents, with idle sessions and per-tile commands available on demand.
 * @param props - scoped tile data, viewing preferences, and Session actions.
 * @returns the selected workspace's Agents board.
 */
export function AgentGrid(props: AgentGridProps) {
  const { t, tiles, workspace, onZoom } = props
  const [showIdle, setShowIdle] = useState(false)
  const zoomed = tiles.find(row => row.id === props.zoomed)
  useEffect(() => {
    if (zoomed === undefined) return
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && !event.defaultPrevented && !event.isComposing) onZoom(undefined)
    }
    window.addEventListener('keydown', onKey)
    return () => { window.removeEventListener('keydown', onKey) }
  }, [zoomed?.id, onZoom])
  const active = tiles.filter(tile => tile.active)
  const activeIds = new Set(active.map(tile => tile.rootId))
  const liveTiles = tiles.filter(tile => tile.active || activeIds.has(tile.id))
  const visible = zoomed === undefined ? (showIdle ? tiles : liveTiles) : [zoomed]
  const running = active.filter(tile => tile.running)
  const rootCount = running.filter(tile => tile.rootId === tile.id).length
  const waiting = active.filter(tile => tile.status === 'pending').length
  return (
    <section className={css.agentBoard} data-agent-board="" data-workspace-id={workspace?.workspaceId}
      aria-label={workspace?.title ?? t('workspace')} aria-busy={props.loading || undefined}
      style={{ '--agent-pane-min': `${props.paneWidth}px` } as CSSProperties}>
      {workspace !== undefined && <header className={css.agentBoardBar}>
        <h2 className={css.agentWsTitle}>{workspace.title}</h2>
        <div className={css.agentSummary} data-agent-summary="" data-running={running.length} data-total={tiles.length}>
          <span>{t('runningAgents', { count: rootCount })}</span>
          <span>{t('runningSubagents', { count: running.length - rootCount })}</span>
          {waiting > 0 && <span>{t('waiting', { count: waiting })}</span>}
        </div>
        <div className={css.agentBoardActions} aria-label={t('actions')}>
          <button type="button" className={css.agentPaneAction} aria-pressed={showIdle}
            onClick={() => { setShowIdle(current => !current) }}>{t(showIdle ? 'liveOnly' : 'allSessions')}</button>
          <button type="button" className={css.agentPaneAction}
            onClick={() => { props.onResize(props.paneWidth <= 248 ? 340 : 248) }}>{t(props.paneWidth <= 248 ? 'density' : 'compact')}</button>
        </div>
      </header>}
      {visible.length > 0 ? <div className={css.agentWs} data-zoom={zoomed !== undefined || undefined}>
        {visible.map(tile => <SessionTile key={tile.id} tile={tile} grid={props} zoomed={tile === zoomed} />)}
      </div> : <p className={css.agentEmpty}>{t(props.loading ? 'loading' : workspace === undefined ? 'chooseWorkspace'
        : tiles.length === 0 ? 'noSessions' : 'noActivity')}</p>}
    </section>
  )
}
