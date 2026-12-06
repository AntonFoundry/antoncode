/** Persisted Browser tab snapshots shared by the body and title slots. */
import { defineStore, type EngineStoreHandle } from '@deepseek-ai/dsh-client-store'
import type { TabId } from '@deepseek-ai/dsh-client-ui-dockkit'
import type { BrowserTabState } from './BrowserPersistence.ts'

const browserPersistence = 'dsh.sidebar-browser.v1'

/**
 * Read searchable metadata for a saved page without attaching its view.
 * @param sessionId - owner of the Browser checkpoint.
 * @param tabId - selected tab within that Session.
 * @returns the title and address if the checkpoint contains both.
 */
export function readSavedBrowserLabel(sessionId: string, tabId: string): { title?: string; detail?: string } {
  try {
    const raw = localStorage.getItem(`${browserPersistence}.${sessionId}`)
    if (raw === null) return {}
    const saved: { byTab?: Record<string, { index?: unknown; entries?: unknown }> } | null = JSON.parse(raw)
    const page = saved?.byTab?.[tabId]
    if (typeof page?.index !== 'number' || !Array.isArray(page.entries)) return {}
    const target: { url?: unknown; title?: unknown } | undefined = page.entries[page.index]
    if (typeof target?.url !== 'string') return {}
    return { title: typeof target.title === 'string' ? target.title : target.url, detail: target.url }
  } catch (_unreadableCheckpoint) { return {} }
}

/** All Browser tabs in one Session-scoped store. */
export interface BrowserState {
  byTab: Record<TabId, BrowserTabState>
}

type BrowserActions = {
  replace: (draft: BrowserState, tabId: TabId, state: BrowserTabState) => void
  forget: (draft: BrowserState, tabId: TabId) => void
}

/**
 * Declare the Session-scoped Browser persistence store.
 * @returns a fresh store handle for Slot registration.
 */
export function createBrowserStore(): EngineStoreHandle<BrowserState, BrowserActions> {
  return defineStore({
    init: (): BrowserState => ({ byTab: {} }),
    persist: browserPersistence,
    actions: {
      replace: (draft, tabId: TabId, state: BrowserTabState) => { draft.byTab[tabId] = state },
      forget: (draft, tabId: TabId) => {
        const byTab: BrowserState['byTab'] = {}
        for (const [id, state] of Object.entries(draft.byTab) as [TabId, BrowserTabState][]) {
          if (id !== tabId) byTab[id] = state
        }
        draft.byTab = byTab
      },
    },
  })
}

/** Browser store handle shared by body and title registrations. */
export type BrowserStore = ReturnType<typeof createBrowserStore>
