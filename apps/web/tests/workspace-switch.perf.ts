/** WebKit timing for switching tabs between two workspaces with saved Chats. */
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { webkit } from 'playwright'
import { expect, it } from 'vitest'
import { syntheticHistory } from '../../../benchmarks/long-session-browser/synthetic-history.ts'
import { launchWebScaffold, seedSession } from './scaffold.ts'
import { newEnglishPage } from './support.ts'

it('measures first and repeated workspace switches', async () => {
  const scaffold = await launchWebScaffold({})
  try {
    const history = syntheticHistory()
    const fixture = async (name: string) => {
      const cwd = join(scaffold.workspaceCwd, name)
      await mkdir(cwd, { recursive: true })
      const id = await seedSession({ ...scaffold, workspaceCwd: cwd },
        history.replaceAll('Synthetic answer ', name + ' answer '), 'workspace-switch-' + name)
      const workspace = await scaffold.ctx.workspaceRegistry.create(cwd, name)
      await workspace.attachSession(id)
      return { id, workspaceId: workspace.id, title: name }
    }
    const alpha = await fixture('Alpha')
    const beta = await fixture('Beta')
    const browser = await webkit.launch()
    try {
      const page = await newEnglishPage(browser, 900)
      await page.addInitScript(({ ids, sessionId }) => {
        localStorage.setItem('dsh.layout.openWorkspaces', JSON.stringify(ids))
        localStorage.setItem('dsh.sessions.current', JSON.stringify({ sessionId }))
      }, { ids: [alpha.workspaceId, beta.workspaceId], sessionId: alpha.id })
      await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
      await page.getByText('Alpha answer 240.', { exact: false }).last().waitFor()
      const context = page.locator('[data-buffer="details"]')
      await page.getByRole('button', { name: 'Toggle context panel', exact: true }).click()
      await context.waitFor()
      const tabs = page.getByRole('navigation', { name: 'Workspaces', exact: true })
      const samples = []
      for (const { title } of [beta, alpha, beta, alpha, beta, alpha, beta, alpha]) {
        const tab = tabs.getByRole('button', { name: title, exact: true })
        await tab.evaluate((button) => {
          button.addEventListener('click', () => {
            performance.mark('workspace-switch')
          }, { capture: true, once: true })
        })
        await tab.click()
        await tabs.locator('button[aria-current="true"]').getByText(title, { exact: true }).waitFor()
        const selected = await page.evaluate(() => performance.now() - performance.getEntriesByName('workspace-switch')[0]!.startTime)
        await page.getByText(title + ' answer 240.', { exact: false }).last().waitFor()
        await context.waitFor({ state: title === alpha.title ? 'visible' : 'detached' })
        const ready = await page.evaluate(async () => {
          await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
          const time = performance.now() - performance.getEntriesByName('workspace-switch')[0]!.startTime
          performance.clearMarks('workspace-switch')
          return time
        })
        const scrollAreaElements = await page.locator('[data-conversation-scroll]').last().locator('*').count()
        const transcriptElements = await page.locator('[data-chat-flow]:not([data-step-process-content])').last().locator('*').count()
        samples.push({ title, selected, ready, scrollAreaElements, transcriptElements })
      }
      console.log(JSON.stringify({ benchmark: 'workspace-switch', browser: browser.version(), samples }))
      const placeholders = page.locator('[data-chat-window-placeholder]')
      expect(await placeholders.count()).toBeGreaterThan(0)
      expect(await page.getByText('Alpha answer 228.', { exact: false }).count()).toBe(0)
      const composer = page.locator('[data-composer-input][contenteditable="true"]').last()
      await composer.focus()
      await page.keyboard.press('Meta+f')
      const find = page.getByRole('textbox', { name: 'Search chat' })
      await find.fill('Alpha answer 228.')
      const match = page.locator('[data-chat-search-current]')
      await match.waitFor()
      expect(await match.textContent()).toContain('Alpha answer 228.')
    } finally {
      await browser.close()
    }
  } finally {
    await scaffold.close()
  }
})
