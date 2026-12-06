/** WebKit timings for split changes beside a loaded Chat. */
import { webkit, type Locator, type Page } from 'playwright'
import { expect, it } from 'vitest'
import { SESSION_ID, syntheticHistory } from '../../../benchmarks/long-session-browser/synthetic-history.ts'
import { launchWebScaffold, seedSession } from './scaffold.ts'
import { newEnglishPage } from './support.ts'

const COMPOSER = '[data-composer-input][contenteditable="true"]'

async function measureClick(page: Page, button: Locator, ready: () => Promise<unknown>): Promise<number> {
  await button.evaluate((element) => {
    element.addEventListener('click', () => performance.mark('pane-action'), { capture: true, once: true })
  })
  await button.click()
  await ready()
  return page.evaluate(async () => {
    await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
    const start = performance.getEntriesByName('pane-action', 'mark').at(-1)
    if (start === undefined) throw new Error('Pane action received no click')
    performance.clearMarks('pane-action')
    return performance.now() - start.startTime
  })
}

async function measureDrag(page: Page, divider: Locator, axis: 'x' | 'y', delta: number) {
  const bounds = await divider.boundingBox()
  if (bounds === null) throw new Error('Split has no divider')
  const neighbor = divider.locator('xpath=following-sibling::*[1]')
  const size = axis === 'x' ? 'width' : 'height'
  const startingSize = (await neighbor.boundingBox())?.[size]
  const x = Math.round(bounds.x + bounds.width / 2)
  const y = Math.round(bounds.y + bounds.height / 2)
  expect(await divider.evaluate((element, point) => element === document.elementFromPoint(point.x, point.y), { x, y })).toBe(true)
  await page.mouse.move(x, y)
  await page.mouse.down()
  await expect.poll(() => divider.getAttribute('data-dragging')).toBe('true')
  const observation = await page.evaluateHandle(() => {
    const save = Storage.prototype.setItem
    let writes = 0
    Storage.prototype.setItem = function (key, value) {
      if (key === 'dsh.layout.wm' || key.startsWith('dsh.layout.wm.')) writes += 1
      save.call(this, key, value)
    }
    let last = performance.now()
    let worstFrame = 0
    let frame = requestAnimationFrame(function sample(now) {
      worstFrame = Math.max(worstFrame, now - last)
      last = now
      frame = requestAnimationFrame(sample)
    })
    return {
      finish() {
        cancelAnimationFrame(frame)
        Storage.prototype.setItem = save
        return { writes, worstFrame }
      },
    }
  })
  try {
    for (let step = 1; step <= 8; step++) {
      const offset = delta * step / 8
      await page.mouse.move(x + (axis === 'x' ? offset : 0), y + (axis === 'y' ? offset : 0))
      await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())))
    }
    const preview = async (): Promise<number> => (await divider.boundingBox())?.[axis] ?? NaN
    await expect.poll(preview).toBeCloseTo(bounds[axis] + delta, 0)
    expect((await neighbor.boundingBox())?.[size]).toBe(startingSize)
    await page.mouse.up()
    await expect.poll(() => divider.getAttribute('data-dragging')).toBeNull()
    await expect.poll(preview).toBeCloseTo(bounds[axis] + delta, 0)
    expect((await neighbor.boundingBox())?.[size]).not.toBe(startingSize)
    return await observation.evaluate(async ({ finish }) => {
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
      return finish()
    })
  } finally {
    await observation.dispose()
  }
}

it('measures window changes with a populated conversation', async () => {
  const scaffold = await launchWebScaffold({ extraOverlayPath: 'apps/web/tests/pin-browse-picker.overlay.yml' })
  try {
    await seedSession(scaffold, syntheticHistory(), SESSION_ID)
    const browser = await webkit.launch()
    try {
      const page = await newEnglishPage(browser, 900)
      await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
      await page.getByRole('treeitem').first().click()
      await page.getByRole('treeitem').nth(1).click()
      await page.getByText('Synthetic answer 240.', { exact: false }).last().waitFor()
      const chat = page.locator('[data-buffer="session"]').first()
      const chats = page.locator('[data-buffer="session"]')
      const context = page.getByRole('button', { name: 'Toggle context panel' })
      const details = page.locator('[data-buffer="details"]')
      if (await details.count() > 0) await context.click()
      const samples = []
      for (let cycle = 0; cycle < 5; cycle++) {
        await chat.locator(COMPOSER).evaluate(element => element.setAttribute('data-layout-witness', ''))
        const open = await measureClick(page, context, () => details.waitFor())
        const contextDivider = details.locator('xpath=../preceding-sibling::*[1]')
        const widen = await measureDrag(page, contextDivider, 'x', -80)
        const narrow = await measureDrag(page, contextDivider, 'x', 80)
        const move = await measureClick(page, details.getByRole('button', { name: 'Move pane left' }), () => chat.locator(COMPOSER).waitFor())
        const close = await measureClick(page, details.getByRole('button', { name: 'Close', exact: true }), () => details.waitFor({ state: 'detached' }))
        const preserved = await chat.locator(COMPOSER).getAttribute('data-layout-witness') === ''
        const split = await measureClick(page, chat.getByRole('button', { name: 'Split below' }), () => expect.poll(() => chats.count()).toBe(2))
        const splitPreserved = await chat.locator(COMPOSER).getAttribute('data-layout-witness') === ''
        const drag = await measureDrag(page, chats.last().locator('xpath=../preceding-sibling::*[1]'), 'y', 80)
        const merge = await measureClick(page, chats.last().getByRole('button', { name: 'Close', exact: true }), () => expect.poll(() => chats.count()).toBe(1))
        samples.push({ open, move, close, split, merge, preserved, splitPreserved, drag, widen, narrow })
      }
      console.log(JSON.stringify({ benchmark: 'window-layout', browser: browser.version(), samples }))
      for (const sample of samples) {
        expect(sample.preserved).toBe(true)
        expect(sample.splitPreserved).toBe(true)
        expect(sample.drag.writes).toBe(1)
      }
    } finally {
      await browser.close()
    }
  } finally {
    await scaffold.close()
  }
})
