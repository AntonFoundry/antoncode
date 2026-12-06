// @vitest-environment jsdom
import { expect, it, vi } from 'vitest'
import { createNativePage } from '../src/client/native/NativeBrowserPage.ts'
import type { NativeBrowserBridge, NativeBrowserEvent } from '../src/types.ts'

it('drives the native carrier and publishes observed navigation state', async () => {
  let listener: ((event: NativeBrowserEvent) => void) | undefined
  const bridge: NativeBrowserBridge = {
    place: vi.fn(), hide: vi.fn(), navigate: vi.fn(), back: vi.fn(), forward: vi.fn(), reload: vi.fn(),
    release: vi.fn(async () => {}), subscribe: vi.fn((_id, next) => { listener = next; return () => { listener = undefined } }),
  }
  let frame: FrameRequestCallback | undefined
  vi.stubGlobal('requestAnimationFrame', vi.fn((next: FrameRequestCallback) => { frame = next; return 1 }))
  vi.stubGlobal('cancelAnimationFrame', vi.fn())
  const persist = vi.fn()
  const page = createNativePage({ initial: undefined, persist, openRequested: vi.fn() }, bridge)
  const host = document.createElement('div')
  host.id = 'native-browser-host'
  let rect = { x: 40, y: 60, width: 320, height: 240 }
  vi.spyOn(host, 'getBoundingClientRect').mockImplementation(() => DOMRect.fromRect(rect))
  const pane = document.createElement('section')
  const activate = vi.fn()
  pane.addEventListener('focus', activate, true)
  pane.append(host)
  document.body.append(pane)
  const unmount = page.presentation.mount(host.id)
  expect(bridge.place).not.toHaveBeenCalled()
  expect(requestAnimationFrame).not.toHaveBeenCalled()
  page.frame.loadUrl({ kind: 'https', url: 'https://example.test/', title: 'example.test' })
  const id = vi.mocked(bridge.subscribe).mock.calls[0]![0]
  expect(bridge.navigate).toHaveBeenCalledWith(id, 'https://example.test/')
  listener?.({ kind: 'activated' })
  expect(activate).not.toHaveBeenCalled()
  listener?.({ kind: 'state', url: 'https://example.test/docs', title: 'Docs', loading: false,
    canGoBack: true, canGoForward: false })
  expect(page.frame.getSnapshot()).toMatchObject({ address: 'observed', loading: false,
    canGoBack: true, target: { url: 'https://example.test/docs', title: 'Docs' } })
  expect(bridge.place).toHaveBeenLastCalledWith(id, rect)
  listener?.({ kind: 'activated' })
  expect(activate).toHaveBeenCalledOnce()
  expect(page.frame.getSnapshot().target?.url).toBe('https://example.test/docs')
  rect = { ...rect, x: 820, y: 210 }
  frame?.(0)
  expect(bridge.place).toHaveBeenLastCalledWith(id, rect)
  host.hidden = true
  listener?.({ kind: 'activated' })
  expect(activate).toHaveBeenCalledOnce()
  await Promise.resolve()
  expect(bridge.hide).toHaveBeenCalledTimes(1)
  expect(cancelAnimationFrame).toHaveBeenCalledWith(1)
  expect(requestAnimationFrame).toHaveBeenCalledTimes(2)
  host.hidden = false
  await Promise.resolve()
  expect(bridge.place).toHaveBeenCalledTimes(3)
  expect(requestAnimationFrame).toHaveBeenCalledTimes(3)
  expect(persist).toHaveBeenCalled()
  page.frame.goBack(); page.frame.goForward(); page.frame.reload()
  expect(bridge.back).toHaveBeenCalled(); expect(bridge.forward).toHaveBeenCalled(); expect(bridge.reload).toHaveBeenCalled()
  unmount()
  expect(bridge.hide).toHaveBeenCalled()
  await page.frame.dispose()
  expect(bridge.release).toHaveBeenCalled()
  expect(cancelAnimationFrame).toHaveBeenCalledWith(1)
  pane.remove()
  vi.restoreAllMocks()
})
