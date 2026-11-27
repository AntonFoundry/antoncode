import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Browser, Page } from 'playwright'
import { chromium } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest'
import type { AgentHandle } from '@deepseek-ai/dsh-agent'
import { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId, type SessionId as SessionIdValue } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-subagent'
import type {} from '@deepseek-ai/dsh-workspace'
import {
  assertFixtureInventory,
  compareOrRefreshGolden,
  launchWebScaffold,
  watchConsole,
  webSnapshotMode,
  type WebScaffold,
} from './scaffold.ts'
import { connectFreshWorkspace, newEnglishPage, saveFailureShot } from './support.ts'

const SNAPSHOT_DIR = fileURLToPath(new URL('./expected/agents-board-live', import.meta.url))
const BOARD_EXPECTED = join(SNAPSHOT_DIR, 'board-digest.expected.txt')
const MODE = webSnapshotMode()
const PROVIDER = 'web-test-board-hold'
const MODEL = 'hold'
const HOLD_TOKEN = /HOLD:([a-z0-9-]+)/

/**
 * Model stub with per-label gates: a request whose messages contain `HOLD:<label>`
 * stays open until `release(label)`; any other request finishes at once.
 */
class GatedAdapter extends LlmAdapter {
  private readonly gates = new Map<string, () => void>()
  private readonly released = new Set<string>()

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const label = HOLD_TOKEN.exec(JSON.stringify(options.messages))?.[1]
    if (label !== undefined && !this.released.has(label)) {
      const signal = options.signal
      if (signal === undefined) throw new Error('gated Web adapter requires a turn signal')
      await new Promise<void>((resolve, reject) => {
        const abort = (): void => {
          reject(signal.reason instanceof Error ? signal.reason : new Error('gated Web adapter aborted'))
        }
        if (signal.aborted) abort()
        else signal.addEventListener('abort', abort, { once: true })
        this.gates.set(label, resolve)
      })
    }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }

  release(label: string): void {
    this.released.add(label)
    this.gates.get(label)?.()
    this.gates.delete(label)
  }

  releaseAll(): void {
    for (const label of [...this.gates.keys()]) this.release(label)
  }
}

interface BoardRow {
  id: string
  status: string
  nested: boolean
}

/** Stable, clock-free projection of the board: summary attributes plus one row per session pane. */
async function boardDigest(page: Page): Promise<{ workspaceId: string | null; summary: Record<string, string | null>; rows: BoardRow[] }> {
  return page.locator('[data-agent-board]').first().evaluate((board) => {
    const summary = board.querySelector('[data-agent-summary]')
    const attr = (name: string): string | null => summary?.getAttribute(name) ?? null
    return {
      workspaceId: board.getAttribute('data-workspace-id'),
      summary: { running: attr('data-running'), total: attr('data-total') },
      rows: [...board.querySelectorAll('[data-agent-session-id]')].map(node => ({
        id: node.getAttribute('data-agent-session-id') ?? '',
        status: node.getAttribute('data-status') ?? '',
        nested: node.getAttribute('data-nested') === 'true',
      })),
    }
  })
}

function renderDigest(digest: Awaited<ReturnType<typeof boardDigest>>, childId: SessionIdValue): string {
  const lines = [
    `workspace: ${digest.workspaceId === null ? '(none)' : '{{alpha}}'}`,
    `summary: running=${digest.summary.running} total=${digest.summary.total}`,
    ...digest.rows.map(row => ({ ...row, id: row.id === childId ? '{{child}}' : row.id }))
      .sort((a, b) => Number(b.nested) - Number(a.nested) || a.id.localeCompare(b.id))
      .map(row => `${row.nested ? '  child' : 'root'} ${row.id} ${row.status}`),
  ]
  return lines.join('\n')
}

function userText(text: string) {
  return createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
}

describe('web e2e: agents board live scope', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let adapter: GatedAdapter
  let alphaId: string
  let betaId: string
  const handles: AgentHandle[] = []
  const childIds: SessionIdValue[] = []
  let tripwire: ReturnType<typeof watchConsole>

  async function createRoot(
    id: string,
    cwd: string,
    workspace: { attachSession(id: SessionIdValue): Promise<unknown> },
    prompt: string,
  ): Promise<AgentHandle> {
    const handle = await scaffold.ctx.agents.create({
      sessionId: SessionId(id),
      meta: { cwd },
      agentOptions: { provider: PROVIDER, model: MODEL },
    })
    handles.push(handle)
    await workspace.attachSession(handle.agent.session.id)
    handle.agent.followup(userText(prompt))
    return handle
  }

  beforeAll(async () => {
    scaffold = await launchWebScaffold()
    adapter = new GatedAdapter()
    scaffold.ctx.effect(
      () => scaffold.ctx.llm.registerAdapter([PROVIDER], adapter),
      'agents board live gated adapter',
    )
    const alphaCwd = join(scaffold.workspaceCwd, 'alpha')
    const betaCwd = join(scaffold.workspaceCwd, 'beta')
    await mkdir(betaCwd, { recursive: true })

    browser = await chromium.launch()
    page = await newEnglishPage(browser)
    tripwire = watchConsole(page)
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
    // Alpha is the connected workspace, so its blank session is the current session.
    await connectFreshWorkspace(page, scaffold.workspaceCwd, 'alpha')
    const alpha = await scaffold.ctx.workspaceRegistry.resolveByPath(alphaCwd)
    if (alpha === undefined) throw new Error('connected alpha workspace was not registered')
    alphaId = alpha.id
    const beta = await scaffold.ctx.workspaceRegistry.create(betaCwd, 'Beta space')
    betaId = beta.id

    // Alpha: two held roots, one completed root that owns a held child.
    await createRoot('board-alpha-one', alphaCwd, alpha, 'alpha one HOLD:alpha-one')
    await createRoot('board-alpha-two', alphaCwd, alpha, 'alpha two HOLD:alpha-two')
    const owner = await createRoot('board-alpha-owner', alphaCwd, alpha, 'alpha owner quick')
    await owner.agent.whenIdle()
    const started = await scaffold.ctx.subagents.startActivation({
      delivery: 'parent',
      provider: 'spawn',
      label: 'board alpha child',
      signal: new AbortController().signal,
      request: { prompt: [{ type: 'text', text: 'child HOLD:alpha-child' }], parent: owner.agent },
    })
    childIds.push(started.childId)
    // Beta: a held root that must never appear on the alpha-scoped board.
    await createRoot('board-beta-one', betaCwd, beta, 'beta marker HOLD:beta-one')
  }, 90_000)

  afterAll(async () => {
    const failures: unknown[] = []
    adapter?.releaseAll()
    for (const id of childIds) {
      const child = scaffold?.ctx.agents.get(id)
      if (child === undefined) continue
      child.cancel({ kind: 'user' })
      await child.whenIdle().catch((error: unknown) => failures.push(error))
    }
    await browser?.close().catch((error: unknown) => failures.push(error))
    for (const handle of handles) await handle.dispose().catch((error: unknown) => failures.push(error))
    await scaffold?.close().catch((error: unknown) => failures.push(error))
    if (failures.length === 1) throw failures[0]
    if (failures.length > 1) throw new AggregateError(failures, 'agents board live teardown failed')
  })

  it('scopes the Agents tab to the current workspace and follows live starts and finishes', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-agents-board-live'))
    // A reload would drop this marker: the whole scenario runs in one page lifetime.
    await page.evaluate(() => { document.documentElement.dataset.boardNoReload = 'true' })
    await page.getByRole('tab', { name: 'Agents' }).click()
    const board = page.locator(`[data-agent-board][data-workspace-id="${alphaId}"]`)
    await board.waitFor({ timeout: 15_000 })
    const pane = (id: string) => board.locator(`[data-agent-session-id="${id}"]`)

    await pane('board-alpha-one').and(page.locator('[data-status="running"]')).waitFor({ timeout: 15_000 })
    await pane('board-alpha-two').and(page.locator('[data-status="running"]')).waitFor({ timeout: 15_000 })
    const child = board.locator('[data-nested="true"][data-status="running"]')
    await child.waitFor({ timeout: 15_000 })
    expect(await child.count()).toBe(1)
    await pane('board-alpha-owner').waitFor({ timeout: 15_000 })

    // Scope: nothing from the other workspace renders anywhere on the board.
    expect(await page.locator('[data-agent-board]').count()).toBe(1)
    expect(await page.locator('[data-agent-session-id="board-beta-one"]').count()).toBe(0)
    expect(await board.innerText()).not.toMatch(/beta/i)

    // Aggregate: two running roots plus one running child.
    const summary = board.locator('[data-agent-summary]')
    await expect.poll(() => summary.getAttribute('data-running'), { timeout: 10_000 }).toBe('3')

    if (MODE === 'refresh') await mkdir(SNAPSHOT_DIR, { recursive: true })
    await compareOrRefreshGolden(
      BOARD_EXPECTED,
      renderDigest(await boardDigest(page), childIds[0]!),
      MODE,
    )

    // Live finish: release one root, no reload.
    adapter.release('alpha-one')
    await expect.poll(
      () => pane('board-alpha-one').and(page.locator('[data-status=running]')).count(),
      { timeout: 15_000 },
    ).toBe(0)
    await expect.poll(() => summary.getAttribute('data-running'), { timeout: 10_000 }).toBe('2')

    // Live finish of the nested child.
    adapter.release('alpha-child')
    await expect.poll(() => board.locator('[data-nested="true"][data-status="running"]').count(), { timeout: 15_000 }).toBe(0)
    await expect.poll(() => summary.getAttribute('data-running'), { timeout: 10_000 }).toBe('1')

    // Live start: a new root in alpha appears running without a reload.
    const alphaCwd = join(scaffold.workspaceCwd, 'alpha')
    const alpha = await scaffold.ctx.workspaceRegistry.resolveByPath(alphaCwd)
    if (alpha === undefined) throw new Error('alpha workspace vanished')
    await createRoot('board-alpha-late', alphaCwd, alpha, 'alpha late HOLD:alpha-late')
    await pane('board-alpha-late').and(page.locator('[data-status="running"]')).waitFor({ timeout: 15_000 })
    await expect.poll(() => summary.getAttribute('data-running'), { timeout: 10_000 }).toBe('2')

    await page.setViewportSize({ width: 390, height: 840 })
    expect(await board.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true)
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.getByRole('tab', { name: 'Chat' }).click()
    await page.keyboard.press('Control+x')
    await page.keyboard.press('w')
    const workspaceInput = page.getByRole('textbox', { name: 'Switch workspace' })
    await workspaceInput.fill('Beta space')
    await page.getByRole('button', { name: /^Beta space / }).waitFor({ timeout: 10_000 })
    await workspaceInput.press('Enter')
    await page.getByRole('tab', { name: 'Agents' }).click()
    const nextBoard = page.locator(`[data-agent-board][data-workspace-id="${betaId}"]`)
    await nextBoard.locator('[data-agent-session-id="board-beta-one"][data-status="running"]').waitFor({ timeout: 10_000 })
    expect(await nextBoard.locator('[data-agent-session-id^="board-alpha-"]').count()).toBe(0)
    adapter.release('beta-one')
    await expect.poll(() => nextBoard.locator('[data-agent-summary]').getAttribute('data-running')).toBe('0')

    expect(await page.evaluate(() => document.documentElement.dataset.boardNoReload)).toBe('true')
    await assertFixtureInventory(SNAPSHOT_DIR, ['board-digest.expected.txt'])
    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  })
})
