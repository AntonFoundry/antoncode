/** Type-only Electron bridge declarations shared by the desktop shell and browser provider. */
import type { Branded } from '@deepseek-ai/dsh-brand'

/** Main-issued identity of one guest reservation. */
export type DesktopBrowserLeaseId = Branded<'DesktopBrowserLeaseId'>

/** A guest's approved, process-local storage partition. */
export interface DesktopBrowserReservation {
  readonly lease: DesktopBrowserLeaseId
  readonly partition: string
}

/** Main-approved request to open an HTTP(S) page from an existing guest. */
export interface DesktopBrowserOpenRequest {
  readonly lease: DesktopBrowserLeaseId
  readonly url: string
}

/** Origin-scoped operations; no Electron objects or arbitrary IPC cross this interface. */
export type NativeBrowserEvent = { readonly kind: 'activated' } | {
  readonly kind: 'shortcut'
  readonly command: 'm-x' | 'switch-buffer' | 'switch-workspace' | 'next-tab' | 'previous-tab'
} | {
  readonly kind: 'state' | 'failed'
  readonly url?: string
  readonly title?: string
  readonly loading: boolean
  readonly canGoBack: boolean
  readonly canGoForward: boolean
  readonly code?: number
  readonly description?: string
}

/** Browser carrier supplied by the native Anton WKWebView shell. */
export interface NativeBrowserBridge {
  place(id: string, bounds: { x: number; y: number; width: number; height: number }): void
  hide(id: string): void
  /** Focus an existing visible guest when supported by the native shell. */
  focus?(id: string): void
  navigate(id: string, url: string): void
  back(id: string): void
  forward(id: string): void
  reload(id: string): void
  release(id: string): Promise<void>
  subscribe(id: string, listener: (event: NativeBrowserEvent) => void): () => void
}

/** Workspace-scoped guest reservations and navigation requests for the desktop browser. */
export interface DesktopBrowserBridge {
  /** @param workspace - resolved storage account. @returns one approved guest reservation. */
  acquire(workspace: string): Promise<DesktopBrowserReservation>
  /** @param lease - the caller's reservation. @returns after its guest has been destroyed. */
  release(lease: DesktopBrowserLeaseId): Promise<void>
  /** @param lease - originating guest. @param listener - approved URL consumer. @returns unsubscribe callback. */
  onOpenRequested(lease: DesktopBrowserLeaseId, listener: (url: string) => void): () => void
}
