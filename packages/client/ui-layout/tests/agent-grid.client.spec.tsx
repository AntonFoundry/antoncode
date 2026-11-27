// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionListState, SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type { WorkspaceView } from '@deepseek-ai/dsh-api-workspace-controller/types'
import { AgentGrid, buildAgentBoard, rootSessionId, type AgentBoardTranslate } from '../src/client/AgentGrid.tsx'
import { agentBoardEn } from '../src/client/agent-board-locales.ts'

afterEach(cleanup)
const id = SessionId
const t: AgentBoardTranslate = (key, params) => agentBoardEn[key].replace(/\{(\w+)\}/g, (_, name: string) => String(params?.[name]))
function row(name: string, fields: Partial<SessionSummary> = {}): SessionSummary {
  return { id: id(name), displayTitle: name, retainedBy: {}, running: false, blank: false, updatedAt: 1_000, ...fields }
}
function list(...rows: SessionSummary[]): SessionListState {
  return { ids: rows.map(row => row.id), byId: Object.fromEntries(rows.map(row => [row.id, row])), phase: 'ready', projectionsBySession: {} }
}
function workspace(name: string, ...roots: string[]): WorkspaceView {
  return { workspaceId: name as WorkspaceView['workspaceId'], path: `/${name}`, title: name,
    sessionIds: roots.map(id), createdAt: '', updatedAt: '' }
}
const alpha = workspace('Alpha', 'Selected root', 'Sibling root', 'Idle owner', 'Idle one')
const beta = workspace('Beta', 'Outsider')
const inner = row('Nested child', { running: true, origin: 'subagent', parentId: id('Intermediate'), cwd: '/Beta' })
const source = list(
  row('Selected root', { retainedBy: { mainView: 1 }, running: true }),
  row('Sibling root', { running: true }), row('Idle owner'), row('Idle one'),
  row('Intermediate', { origin: 'subagent', parentId: id('Idle owner') }), inner,
  row('Outsider', { running: true, cwd: '/Alpha' }),
  row('Outsider child', { running: true, origin: 'subagent', parentId: id('Outsider') }),
  row('Orphan', { running: true, origin: 'subagent', parentId: id('unknown') }),
  row('Cycle', { running: true, origin: 'subagent', parentId: id('Cycle') }),
)
function props(overrides: Partial<Parameters<typeof AgentGrid>[0]> = {}): Parameters<typeof AgentGrid>[0] {
  return { workspace: alpha, tiles: buildAgentBoard(alpha, source, new Map()), loading: false,
    currentSessionId: id('Selected root'), paneWidth: 248, zoomed: undefined, t,
    onResize: vi.fn(), onZoom: vi.fn(), onOpen: vi.fn(), onInterrupt: vi.fn(async () => {}),
    onPrompt: vi.fn(async () => {}), ...overrides }
}

describe('workspace Agent projection', () => {
  it('assigns every depth by root membership, not cwd, and fails closed on orphan or cyclic lineage', () => {
    expect(rootSessionId(inner.id, source.byId)).toBe(id('Idle owner'))
    expect(rootSessionId(id('Orphan'), source.byId)).toBeUndefined()
    expect(rootSessionId(id('Cycle'), source.byId)).toBeUndefined()
    const tiles = buildAgentBoard(alpha, source, new Map())
    expect(tiles.map(tile => tile.id).sort()).toEqual(['Idle one', 'Idle owner', 'Intermediate', inner.id, 'Selected root', 'Sibling root'].sort())
    expect(buildAgentBoard(beta, source, new Map()).map(tile => tile.id)).toEqual(['Outsider', 'Outsider child'])
    expect(buildAgentBoard(undefined, source, new Map())).toEqual([])
  })

  it('carries descendants when their root moves and preserves running while awaiting interaction', () => {
    const status = new Map([[inner.id, { running: true, completionUnread: false,
      pendingInteraction: { key: 'approval', kind: 'approval', sessionId: inner.id } }]])
    const moved = buildAgentBoard(workspace('Beta', 'Outsider', 'Idle owner'), source, status)
    expect(moved.find(tile => tile.id === inner.id)).toMatchObject({ parentTitle: 'Intermediate', status: 'pending', running: true })
    expect(buildAgentBoard(workspace('Alpha', 'Selected root'), source, status).map(tile => tile.id)).toEqual(['Selected root'])
  })
})

describe('workspace Agent tiles', () => {
  it('shows all active roots and descendants, with separately counted agents and subagents', () => {
    const { container, rerender } = render(<AgentGrid {...props()} />)
    expect(screen.getByText('Agents running: 2')).toBeTruthy()
    expect(screen.getByText('Subagents running: 1')).toBeTruthy()
    expect(screen.getByText('Idle owner')).toBeTruthy()
    expect(screen.getByText('Subagent of Intermediate')).toBeTruthy()
    expect(screen.queryByText('Idle one')).toBeNull()
    expect(screen.queryByText('Outsider')).toBeNull()
    expect(container.querySelector('[data-agent-session-id="Nested child"]')?.getAttribute('data-nested')).toBe('true')
    const reduced = list(...Object.values(source.byId).map(entry => ({ ...entry, running: false })))
    rerender(<AgentGrid {...props({ tiles: buildAgentBoard(alpha, reduced, new Map()) })} />)
    expect(screen.getByText('Agents running: 0')).toBeTruthy()
    expect(screen.getByText('No agents are running or waiting in this workspace.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Show idle sessions' }))
    expect(screen.getByText('Idle one')).toBeTruthy()
    rerender(<AgentGrid key="Beta" {...props({ workspace: beta, tiles: buildAgentBoard(beta, source, new Map()) })} />)
    expect(screen.getByText('Outsider')).toBeTruthy()
    expect(screen.queryByText('Selected root')).toBeNull()
  })

  it('addresses open and stop to the specific child without opening the parent', async () => {
    const callbacks = props()
    const { container } = render(<AgentGrid {...callbacks} />)
    const child = within(container.querySelector<HTMLElement>('[data-agent-session-id="Nested child"]')!)
    await act(async () => { fireEvent.click(child.getByRole('button', { name: 'Stop' })) })
    expect(callbacks.onInterrupt).toHaveBeenCalledWith(inner.id)
    expect(callbacks.onOpen).not.toHaveBeenCalled()
    fireEvent.click(child.getByRole('button', { name: 'Nested child' }))
    expect(callbacks.onOpen).toHaveBeenCalledWith(inner.id)
  })

  it('preserves the draft on rejected or duplicate sends and Escape unzooms', async () => {
    const reply = Promise.withResolvers<undefined>()
    const onPrompt = vi.fn(() => reply.promise)
    const callbacks = props({ zoomed: inner.id, onPrompt })
    render(<AgentGrid {...callbacks} />)
    const input = screen.getByRole<HTMLInputElement>('textbox', { name: 'Prompt Nested child' })
    fireEvent.change(input, { target: { value: 'next step' } })
    const form = input.closest('form')!
    fireEvent.submit(form)
    fireEvent.submit(form)
    expect(onPrompt).toHaveBeenCalledExactlyOnceWith(inner.id, 'next step', 'steer')
    await act(async () => { reply.reject(new Error('Prompt not accepted')); await reply.promise.catch(() => {}) })
    expect(input.value).toBe('next step')
    expect(screen.getByRole('alert').textContent).toBe('Prompt not accepted')
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(callbacks.onZoom).toHaveBeenCalledWith(undefined)
  })
})
