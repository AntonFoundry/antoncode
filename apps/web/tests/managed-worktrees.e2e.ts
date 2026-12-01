/** Checkout reuse and explicit managed isolation through the shipped Web composition. */
import { execFile } from 'node:child_process'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { chromium } from 'playwright'
import { expect, it, onTestFinished } from 'vitest'
import type {} from '@deepseek-ai/dsh-worktree'
import {
  captureStableAria, compareOrRefreshGolden, launchWebScaffold,
  readPersistedEvents, seedSession, watchConsole, webSnapshotMode,
} from './scaffold.ts'
import { newEnglishPage } from './support.ts'

const FIXTURE = fileURLToPath(new URL('../../../snapshots/web/seeded-history/session.v3.jsonl', import.meta.url))
const EXPECTED = fileURLToPath(new URL('./expected/managed-worktrees/checkout-mode.expected.md', import.meta.url))
const exec = promisify(execFile)

it.skipIf(webSnapshotMode() === 'record')('reuses checkout files by default and creates managed isolation only when selected', async () => {
  const scaffold = await launchWebScaffold({})
  const browserPromise = chromium.launch()
  onTestFinished(async () => {
    try { await (await browserPromise).close() }
    finally { await scaffold.close() }
  })
  const repository = scaffold.workspaceCwd
  const git = (...args: string[]) => exec('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd: repository,
    env: {
      ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '', GIT_CONFIG_PARAMETERS: '', GIT_CONFIG_COUNT: '0',
      GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_INDEX_FILE: undefined,
    },
  })
  await git('init', '-b', 'main')
  await writeFile(join(repository, 'retained.txt'), 'original\n')
  await git('add', 'retained.txt')
  await git('-c', 'user.name=Workspace fixture', '-c', 'user.email=workspace@example.invalid',
    '-c', 'commit.gpgSign=false', 'commit', '-m', 'initial')
  const sourceId = await seedSession(scaffold, await readFile(FIXTURE, 'utf8'), 'managed-worktree-source')
  const workspace = await scaffold.ctx.workspaceRegistry.create(repository)
  await workspace.attachSession(sourceId)
  const page = await newEnglishPage(await browserPromise)
  await page.addInitScript((sessionId) => {
    Object.defineProperty(navigator, 'platform', { value: 'MacIntel' })
    localStorage.setItem('dsh.sessions.current', JSON.stringify({ sessionId }))
  }, sourceId)
  const tripwire = watchConsole(page)
  await page.goto(scaffold.authenticatedUrl)
  await page.getByText('DONE', { exact: true }).waitFor()
  await expect.poll(() => scaffold.ctx.agents.list().find(agent => agent.session.id === sourceId)
    ?.session.snapshotEvents().some(event => event.type === 'approval/policy')).toBe(true)
  const source = scaffold.ctx.agents.list().find(agent => agent.session.id === sourceId)!
  await scaffold.ctx.sessions.flush(source.session)
  const sourceEvents = await readPersistedEvents(scaffold, sourceId)

  const createSession = async (): Promise<string> => {
    const [response] = await Promise.all([
      page.waitForResponse('**/api/session/create'),
      page.keyboard.press('Meta+Alt+N'),
    ])
    const body = await response.json() as { result: { ok: boolean; value: { sessionId: string } } }
    expect(body.result.ok).toBe(true)
    await page.locator(`[data-conversation-session="${body.result.value.sessionId}"]`).waitFor()
    return body.result.value.sessionId
  }
  const ordinary = await createSession()
  const headers = async () => (await scaffold.ctx.sessionPersistence.list()).map(item => item.header)
  expect((await headers()).find(header => header.id === ordinary)?.cwd).toBe(repository)
  expect(await scaffold.ctx.worktreeRegistry.list(repository)).toEqual([])
  const bar = page.locator('[data-composer-context-bar]')
  await bar.getByRole('button', { name: 'Repository branch: main', exact: true }).click()
  await compareOrRefreshGolden(EXPECTED,
    await captureStableAria(page, '[data-composer-context-bar]', repository), webSnapshotMode())
  await page.getByRole('menuitem', { name: 'New worktree (next session)', exact: true }).click()
  await expect.poll(() => scaffold.ctx.worktreeRegistry.pref(repository)).toEqual({ mode: 'new' })
  await createSession()
  const records = await scaffold.ctx.worktreeRegistry.list(repository)
  expect(records).toHaveLength(1)
  const isolated = records[0]!
  expect(isolated.path.startsWith(`${join(scaffold.harnessHome, 'worktrees')}/`)).toBe(true)
  expect(isolated.workspaceId).toBeDefined()
  await writeFile(join(isolated.path, 'retained.txt'), 'isolated\n')
  expect(await readFile(join(repository, 'retained.txt'), 'utf8')).toBe('original\n')
  expect((await headers()).filter(header => header.cwd === repository).length).toBe(2)
  expect((await headers()).filter(header => header.cwd === isolated.path).length).toBe(1)
  expect(await readPersistedEvents(scaffold, sourceId)).toEqual(sourceEvents)
  expect(tripwire.pageErrors).toEqual([])
})
