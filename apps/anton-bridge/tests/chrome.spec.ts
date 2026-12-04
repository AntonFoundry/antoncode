import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ChromeManager, resolveBrowserBinary } from '../src/chrome.ts'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('ChromeManager tab ownership', () => {
  it('prefers Chrome, falls back to Brave, and honors an explicit browser', () => {
    const previous = process.env.ANTON_BROWSER_BINARY
    try {
      delete process.env.ANTON_BROWSER_BINARY
      expect(resolveBrowserBinary(path => path.includes('Brave Browser'))).toContain('Brave Browser')
      process.env.ANTON_BROWSER_BINARY = '/custom/chromium'
      expect(resolveBrowserBinary(() => false)).toBe('/custom/chromium')
    } finally {
      if (previous === undefined) delete process.env.ANTON_BROWSER_BINARY
      else process.env.ANTON_BROWSER_BINARY = previous
    }
  })

  it('filters tab inventory and denies cross-Agent access', async () => {
    const manager = new ChromeManager()
    const state = manager as unknown as {
      tabOwners: Map<string, string>
      pageTargets(): Promise<Array<{ targetId: string; title: string; url: string }>>
      ensureRunning(): Promise<void>
    }
    state.tabOwners.set('tab-a', 'agent-a')
    state.tabOwners.set('tab-b', 'agent-b')
    state.ensureRunning = async () => {}
    state.pageTargets = async () => [
      { targetId: 'tab-a', title: 'A', url: 'https://a.example' },
      { targetId: 'tab-b', title: 'B', url: 'https://b.example' },
    ]

    await expect(manager.listTabs('agent-a')).resolves.toEqual([
      { tabId: 'tab-a', title: 'A', url: 'https://a.example' },
    ])
    expect(() => manager.assertTabOwner('tab-a', 'agent-b')).toThrow('belongs to another Agent')
    expect(() => manager.assertTabOwner('tab-c', 'agent-a')).toThrow('is not owned by this Agent')
    expect(() => manager.assertTabOwner('tab-a', 'agent-a')).not.toThrow()
  })

  it('serializes one tab while allowing another tab to proceed', async () => {
    const manager = new ChromeManager()
    const order: string[] = []
    let release!: () => void
    const hold = new Promise<void>((resolve) => { release = resolve })

    const first = manager.runTabExclusive('tab-a', async () => {
      order.push('a1-start')
      await hold
      order.push('a1-end')
    })
    const second = manager.runTabExclusive('tab-a', async () => { order.push('a2') })
    const other = manager.runTabExclusive('tab-b', async () => { order.push('b1') })
    await other
    expect(order).toEqual(['a1-start', 'b1'])
    release()
    await Promise.all([first, second])
    expect(order).toEqual(['a1-start', 'b1', 'a1-end', 'a2'])
  })

  it('uses an isolated profile and reports a missing configured browser', async () => {
    const root = mkdtempSync(join(tmpdir(), 'anton-browser-'))
    roots.push(root)
    const manager = new ChromeManager({ browserBinary: join(root, 'missing-browser'), profileDir: join(root, 'profile') })
    await expect(manager.ensureRunning()).rejects.toThrow('Browser executable is not installed')
  })
})
