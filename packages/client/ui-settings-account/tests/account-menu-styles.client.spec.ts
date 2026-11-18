/** Topbar account and sidebar feedback controls stay quiet by default. */
import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'

it('uses transparent compact account and feedback controls', () => {
  for (const file of ['AccountMenu.module.css', 'FeedbackAction.module.css']) {
    const css = readFileSync(new URL(`../src/client/${file}`, import.meta.url), 'utf8')
    expect(css).toContain('width: 36px')
    expect(css).toContain('height: 36px')
    expect(css).toContain('background: transparent')
  }
})
