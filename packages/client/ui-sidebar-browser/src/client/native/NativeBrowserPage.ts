/** Native WKWebView navigation presented over a Sidebar viewport. */
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import { createSnapshotStore, type SnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { BrowserFrame, BrowserFrameState } from '../browser/BrowserFrame.ts'
import { emptyBrowserFrame } from '../browser/BrowserFrame.ts'
import type { BrowserPage, BrowserPageOptions } from '../browser/BrowserPage.ts'
import { browserAddressCheckpoint } from '../browser/BrowserPersistence.ts'
import type { BrowserPresentation } from '../view/BrowserPresentation.ts'
import type { BrowserTarget } from '../browser/url.ts'
import type { NativeBrowserBridge, NativeBrowserEvent } from '../../types.ts'

const HIDDEN = '[hidden], [aria-hidden="true"], [inert]'

class NativePresentation implements BrowserPresentation {
  private animationFrame: ReturnType<typeof requestAnimationFrame> | undefined
  private placement: string | undefined
  private host: HTMLElement | undefined
  private loaded = false
  constructor(private readonly id: string, private readonly bridge: NativeBrowserBridge) {}
  mount(viewportId: string): () => void {
    const host = document.getElementById(viewportId)
    if (host === null) throw new Error('native browser presentation: viewport is not mounted')
    host.setAttribute('data-native-browser-viewport', '')
    this.host = host
    const visibility = new MutationObserver(() => { this.trackPosition() })
    const focus = (): void => {
      this.trackPosition()
      if (this.placement !== undefined) this.bridge.focus?.(this.id)
    }
    host.addEventListener('dsh-focus-browser-page', focus)
    for (let ancestor: HTMLElement | null = host; ancestor !== null; ancestor = ancestor.parentElement) {
      visibility.observe(ancestor, { attributes: true, attributeFilter: ['hidden', 'aria-hidden', 'inert'] })
    }
    this.trackPosition()
    return () => {
      visibility.disconnect()
      host.removeEventListener('dsh-focus-browser-page', focus)
      host.removeAttribute('data-native-browser-viewport')
      this.host = undefined
      this.trackPosition()
    }
  }
  setLoaded(loaded: boolean): void {
    this.loaded = loaded
    this.trackPosition()
  }
  activate(): void {
    const host = this.host
    if (this.placement === undefined || host === undefined || !host.isConnected || host.closest(HIDDEN) !== null) return
    // Notify the dock and frame ancestors without transferring keyboard input
    // away from the native guest.
    host.dispatchEvent(new FocusEvent('focus'))
  }
  shortcut(command: Extract<NativeBrowserEvent, { kind: 'shortcut' }>['command']): void {
    const host = this.host
    if (this.placement === undefined || host === undefined || !host.isConnected || host.closest(HIDDEN) !== null) return
    this.activate()
    host.dispatchEvent(new CustomEvent('dsh-native-browser-shortcut', { bubbles: true, detail: command }))
  }
  private hide(): void {
    if (this.placement === undefined) return
    this.placement = undefined
    this.bridge.hide(this.id)
  }
  private trackPosition(): void {
    const host = this.host
    if (!this.loaded || host === undefined || !host.isConnected || host.closest(HIDDEN) !== null) {
      if (this.animationFrame !== undefined) cancelAnimationFrame(this.animationFrame)
      this.animationFrame = undefined
      this.hide()
      return
    }
    this.sync(host)
    this.animationFrame ??= requestAnimationFrame(() => {
      this.animationFrame = undefined
      this.trackPosition()
    })
  }
  private sync(host: HTMLElement): void {
    const { x, y, width, height } = host.getBoundingClientRect()
    if (width <= 0 || height <= 0) { this.hide(); return }
    const placement = `${x},${y},${width},${height}`
    if (placement === this.placement) return
    this.placement = placement
    this.bridge.place(this.id, { x, y, width, height })
  }
}

class NativeFrame implements BrowserFrame {
  private readonly store: SnapshotStore<BrowserFrameState> = createSnapshotStore(emptyBrowserFrame())
  private target: BrowserTarget | undefined
  private stop: (() => void) | undefined
  constructor(private readonly id: string, private readonly options: BrowserPageOptions,
    private readonly bridge: NativeBrowserBridge, private readonly presentation: NativePresentation) {
    this.stop = bridge.subscribe(id, (event) => { this.observe(event) })
  }
  getSnapshot = (): BrowserFrameState => this.store.getSnapshot()
  subscribe = (listener: () => void): (() => void) => this.store.subscribe(listener)
  loadUrl(target: BrowserTarget): void {
    this.target = target
    this.store.set({ ...this.store.getSnapshot(), target, address: 'requested', loading: true, error: undefined })
    this.bridge.navigate(this.id, target.url)
  }
  goBack(): void { this.bridge.back(this.id) }
  goForward(): void { this.bridge.forward(this.id) }
  reload(): void { this.bridge.reload(this.id) }
  async dispose(): Promise<void> {
    this.stop?.()
    this.stop = undefined
    await this.bridge.release(this.id)
  }
  private observe(event: NativeBrowserEvent): void {
    if (event.kind === 'activated') {
      this.presentation.activate()
      return
    }
    if (event.kind === 'shortcut') {
      this.presentation.shortcut(event.command)
      return
    }
    const current = this.store.getSnapshot()
    if (event.kind === 'failed') {
      this.presentation.setLoaded(false)
      this.store.set({ ...current, loading: false, canGoBack: event.canGoBack, canGoForward: event.canGoForward,
        error: { code: event.code, description: event.description } })
      return
    }
    const target = event.url === undefined ? this.target : { kind: event.url.startsWith('https:') ? 'https' as const : 'http' as const,
      url: event.url, title: event.title ?? new URL(event.url).hostname }
    if (target !== undefined) this.target = target
    this.store.set({ ...current, target, address: target === undefined ? 'empty' : 'observed', loading: event.loading,
      canGoBack: event.canGoBack, canGoForward: event.canGoForward, error: undefined })
    if (!event.loading && event.url !== undefined && target !== undefined) {
      this.presentation.setLoaded(true)
      this.options.persist(browserAddressCheckpoint(target, 1))
    }
  }
}

/**
 * Assemble a native WKWebView page whose physical view is owned by Anton.app.
 * @param options - callbacks and initial state for the page.
 * @param bridge - native view lifecycle and navigation operations.
 * @returns the frame and presentation for one native page.
 */
export function createNativePage(options: BrowserPageOptions, bridge: NativeBrowserBridge): BrowserPage {
  const id = randomUUID()
  const presentation = new NativePresentation(id, bridge)
  const frame = new NativeFrame(id, options, bridge, presentation)
  return { frame, presentation }
}
