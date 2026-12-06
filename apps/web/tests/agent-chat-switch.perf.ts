/** WebKit interaction timing for switching between a loaded transcript and the Agents board. */
import { webkit, type Locator, type Page } from 'playwright'
import { expect, it } from 'vitest'
import { HISTORY_TURNS, SESSION_ID, syntheticHistory } from '../../../benchmarks/long-session-browser/synthetic-history.ts'
import { launchWebScaffold, seedSession } from './scaffold.ts'
import { newEnglishPage } from './support.ts'

const COMPOSER = '[data-composer-input][contenteditable="true"]'
const TAIL = '[data-chat-flow-key^="9:turn-tail"]'

async function switchMode(page: Page, tab: Locator, ready: Locator): Promise<number> {
  await tab.evaluate((button) => {
    button.addEventListener('click', (event) => {
      if (event.isTrusted) performance.mark('layout-mode-click')
    }, { capture: true, once: true })
  })
  await tab.click()
  await ready.waitFor()
  return page.evaluate(async () => {
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => { resolve() })))
    const start = performance.getEntriesByName('layout-mode-click', 'mark').at(-1)
    if (start === undefined) throw new Error('layout switch received no trusted click')
    performance.clearMarks('layout-mode-click')
    return performance.now() - start.startTime
  })
}

it('measures warm layout switches with loaded history', async () => {
  const scaffold = await launchWebScaffold({})
  try {
    await seedSession(scaffold, syntheticHistory(), SESSION_ID)
    const browser = await webkit.launch()
    try {
      const page = await newEnglishPage(browser, 900)
      await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
      await page.getByRole('treeitem').first().click()
      await page.getByRole('treeitem').nth(1).click()
      const chat = page.getByRole('tablist', { name: 'Layout mode' }).getByRole('tab', { name: 'Chat', exact: true })
      const agents = page.getByRole('tablist', { name: 'Layout mode' }).getByRole('tab', { name: 'Agents', exact: true })
      const composer = page.locator(COMPOSER).last()
      const lastAnswer = page.getByText('Synthetic answer 240.', { exact: false }).last()
      await lastAnswer.waitFor()
      const older = page.getByRole('button', { name: 'Load earlier', exact: true })
      while (await page.locator(TAIL).count() < HISTORY_TURNS) {
        const count = await page.locator(TAIL).count()
        await older.focus()
        await older.press('Enter')
        await expect.poll(() => page.locator(TAIL).count()).toBeGreaterThan(count)
      }
      const toTail = page.getByRole('button', { name: 'Back to bottom', exact: true })
      if (await toTail.isVisible()) {
        await toTail.click()
        await toTail.waitFor({ state: 'hidden' })
      }
      const scrollport = page.locator('[data-conversation-scroll]').last()
      const bounds = await scrollport.boundingBox()
      if (bounds === null) throw new Error('Chat has no visible scrollport')
      await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + 100)
      await page.mouse.wheel(0, -380)
      await toTail.waitFor()
      await composer.fill('A draft to keep while viewing Agents')
      await composer.evaluate((element) => { element.setAttribute('data-switch-witness', '') })
      const scrollTop = await scrollport.evaluate(element => element.scrollTop)
      const samples = []
      for (let cycle = 0; cycle < 5; cycle++) {
        const toAgents = await switchMode(page, agents, page.locator('[data-agent-board]'))
        const toChat = await switchMode(page, chat, lastAnswer)
        expect(await composer.getAttribute('data-switch-witness')).toBe('')
        expect(await composer.textContent()).toBe('A draft to keep while viewing Agents')
        const after = await scrollport.evaluate(element => element.scrollTop)
        expect(Math.abs(after - scrollTop)).toBeLessThanOrEqual(1)
        samples.push({ toAgents, toChat })
      }
      console.log(JSON.stringify({ benchmark: 'agent-chat-switch', browser: browser.version(), samples }))
    } finally {
      await browser.close()
    }
  } finally {
    await scaffold.close()
  }
})
