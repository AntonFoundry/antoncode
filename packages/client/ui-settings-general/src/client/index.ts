/**
 * Settings shell and ownerless-copy plugin, browser half: the trigger root in
 * the sidebar foot (opens the settings window through ctx.layout), the
 * window body — section navigation and pages — and the onboarding stage;
 * plus everything on the Settings pages that belongs to no single feature:
 * the header chrome content, local-document action, General section,
 * `settings` dictionaries, and the Host release change confirmation.
 * Feature-owned rows and sections stay with their features.
 * Export discipline: packages/client/AGENTS.md.
 */
import type { Context as ClientContext } from '@deepseek-ai/cordis'
// Type-only: pulls the remoteAccess service merge (ctx.remoteAccess).
import type {} from '@deepseek-ai/dsh-api-remote-access/client'
// Type-only: pulls the ctx.remote merge and its fixed Host facts.
import type {} from '@deepseek-ai/dsh-api-remotes/client'
import type { ConnectionHandle } from '@deepseek-ai/dsh-client-connection/client'
// Type-only: pulls the ctx.modules merge.
import type {} from '@deepseek-ai/dsh-client-modules/client'
import { resolveSlotLabel } from '@deepseek-ai/dsh-client-ui-slots'
// Type-only: the settings slot declarations, the ctx.configForms Context
// merge, and ctx.layout (the settings window's open/close actions).
// Cross-plugin collaboration goes through the service, never a value import
// (client bundle purity gate).
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
// Type-only: pulls ctx.locale into this program.
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type {} from '@deepseek-ai/dsh-client-ui-session/client'
import type {} from '@deepseek-ai/dsh-client-product-analytics/client'
import type {
  SettingsOnboardingStep, SettingsRootInjected, SettingsSectionRow, SettingsWindowInjected,
} from './shell-contract.ts'
import type { ShortcutCommandId } from '@deepseek-ai/dsh-client-shortcuts/client'
import { SettingsRoot, SettingsWindow, SettingsAccountLauncher } from './SettingsRoot.tsx'
import { DesktopUpdateBadge } from './DesktopUpdateIndicator.tsx'
import type { DesktopUpdateBridge } from '../types.ts'
import { DesktopUpdateSource } from './desktop-update-source.ts'
import { HeaderContent, TriggerContent } from './chrome.tsx'
import { GeneralSection } from './GeneralSection.tsx'
import { CurrentVersionRow } from './CurrentVersionRow.tsx'
import { DeveloperToolsRow, type DeveloperToolsRowInjected } from './DeveloperToolsRow.tsx'
import { GoalRoundsRow } from './GoalRoundsRow.tsx'
import { GoalRoundsController, GOAL_NS } from './goal-rounds-controller.ts'
import { SettingsDocumentAction } from './SettingsDocumentAction.tsx'
import type { SettingsDocumentActionInjected } from './SettingsDocumentAction.tsx'
import { SettingsDocumentStore } from './settings-document-store.ts'
import { HostReleasePrompt, type HostReleasePromptInjected } from './HostReleasePrompt.tsx'
import { en, ja, es, fr, de, ru, pt, zh, type SettingsKey } from './locales.ts'

export type {
  HeaderContentProps, TriggerContentProps,
} from './chrome.tsx'
export type {
  GeneralSectionComponentProps,
} from './GeneralSection.tsx'
export type { SettingsDocumentActionInjected, SettingsDocumentActionProps } from './SettingsDocumentAction.tsx'
export type { SettingsDocumentState } from './settings-document-store.ts'
export { SettingsDocumentStore } from './settings-document-store.ts'
export type { SettingsKey } from './locales.ts'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** Shell chrome + shell-owned General section copy. */
    settings: SettingsKey
  }
}

/** Dictionary namespace owned by this plugin (shell chrome + General copy). */
const NS = 'settings'

/**
 * Required services (cordis fiber inject). The target slots are declared by
 * ui-settings and ui-layout, whose activation order relative to this one is
 * NOT constrained; registrations depend on their slots through
 * `slots.inject()`.
 */
export const inject = ['slots', 'locale', 'connection', 'remote', 'remote.settings', 'configForms', 'shortcuts', 'modules', 'remoteAccess', 'layout']

/**
 * Register the `settings` dictionaries, the chrome content, and the General
 * section, each once its slot declaration is on the ledger.
 * @param ctx - client root context.
 */
export function apply(ctx: ClientContext): void {
  ctx.slots.inject('settings.general.item', () => ctx.slots.register({
    name: 'settings.general.item', id: 'developer-tools', order: 15, locale: NS,
    inject: (): DeveloperToolsRowInjected => ({
      hooks: { developerTools: ctx.configForms.developerTools.enabled },
      setEnabled: async (enabled) => {
        const settings = ctx.configForms.get<{ enabled: boolean }>('ui-settings')
        const previous = settings.getSnapshot().value?.enabled
        const timestamp = Date.now()
        await ctx.configForms.developerTools.setEnabled(enabled)
        if (previous !== undefined && previous !== enabled && settings.getSnapshot().value?.enabled === enabled) {
          ctx.get('productAnalytics')?.track('code_work_view_toggle', { is_enabled: enabled }, timestamp)
        }
      },
    }),
  }, DeveloperToolsRow))
  const goalRounds = new GoalRoundsController(ctx.configForms.get(GOAL_NS))
  ctx.effect(() => () => { goalRounds.dispose() }, 'ui-settings-general: goal rounds form')
  ctx.effect(() => ctx.configForms.whileServed([GOAL_NS], () => ctx.slots.inject('settings.general.item', () => ctx.slots.register({
    name: 'settings.general.item', id: 'goal-rounds', order: 20, locale: NS, inject: () => goalRounds.inject(),
  }, GoalRoundsRow))), 'ui-settings-general: goal rounds row')
  // Version information follows the core preferences.
  ctx.slots.inject('settings.general.item', () => ctx.slots.register({
    name: 'settings.general.item', id: 'current-version', order: 100, locale: NS,
  }, CurrentVersionRow))
  ctx.effect(() => ctx.locale.register(NS, { zh, en, ja, es, fr, de, ru, pt }), 'ui-settings-general: dictionaries')
  const connection = ctx.get('connection') as ConnectionHandle
  const carrier = (globalThis as typeof globalThis & { dshDesktop?: { protocolVersion: number; updates?: DesktopUpdateBridge } }).dshDesktop
  const desktopUpdate = new DesktopUpdateSource(carrier?.protocolVersion === 1 ? carrier.updates : undefined)
  ctx.effect(() => () => { desktopUpdate.dispose() }, 'ui-settings-general: desktop update carrier')
  ctx.slots.inject('sidebar.toggle.badge', () => ctx.slots.register({
    name: 'sidebar.toggle.badge', locale: NS,
    inject: () => ({ hooks: { desktopUpdate: desktopUpdate.store, connectionState: connection.state } }),
  }, DesktopUpdateBadge))

  // Copy freshness is framework-owned: components read the standard `t`
  // seat, and the nav label is a thunk the owner resolves per render — no
  // locale/change re-registration wiring.
  const t = ctx.locale.bind(NS)
  // The shared ConfigForm mirror updates after document commits and reconnects.
  const documentController = ctx.remote.$host.isLoopback
    ? new SettingsDocumentStore(ctx, ctx.configForms.describe())
    : undefined
  const documentInjected = documentController === undefined
    ? undefined
    : (): SettingsDocumentActionInjected => ({
      controller: documentController,
      hooks: { snapshot: documentController.store },
    })
  ctx.effect(() => () => { documentController?.dispose() }, 'ui-settings-general: document action directory')
  // The settings shell: this package occupies the sidebar-owned trigger hole
  // and the layout-owned settings window body, declaring each one's slots.
  // Ledger → nav-row projection as an observable source (uSES contract:
  // getSnapshot returns the cached rows until the ledger version moves).
  // Labels may be locale-following thunks, so the cache key includes the
  // locale revision and subscribers ride both sources.
  let rowsVersion = -1
  let rowsRevision = -1
  let rows: readonly SettingsSectionRow[] = []
  let onboardingVersion = -1
  let onboardingSteps: readonly SettingsOnboardingStep[] = []
  // The window's active section: one shared source, written by the nav and
  // by the onboarding coordinator's openSection, read through the bound hook.
  let activeSnapshot = { activeId: undefined as string | undefined }
  const sectionWatchers = new Set<() => void>()
  const setActiveSection = (id: string | undefined): void => {
    activeSnapshot = { activeId: id }
    for (const listener of sectionWatchers) listener()
  }
  const layout = ctx.layout
  let requestedOnboarding: string | undefined
  const onboardingWatchers = new Set<() => void>()
  const rootInjected = (): SettingsRootInjected => ({
    requestOnboarding: (id) => { requestedOnboarding = id; for (const listener of onboardingWatchers) listener() },
    openWindow: () => { layout.openSettings() },
    openSection: (id) => {
      setActiveSection(id)
      layout.openSettings()
    },
    openDesktopUpdate: () => { desktopUpdate.open() },
    reconnect: () => { connection.reconnect() },
    hooks: {
      requestedOnboarding: {
        getSnapshot: () => requestedOnboarding,
        subscribe: (listener) => {
          onboardingWatchers.add(listener)
          return () => { onboardingWatchers.delete(listener) }
        },
      },
      shortcuts: ctx.shortcuts.catalog,
      desktopUpdate: desktopUpdate.store,
      connectionState: connection.state,
      settingsOpen: {
        getSnapshot: () => layout.settingsOpen(),
        subscribe: listener => layout.onSettingsOpenChange(listener),
      },
      onboardingSteps: {
        getSnapshot: () => {
          const version = ctx.slots.getVersion('settings.onboarding')
          if (version !== onboardingVersion) {
            onboardingVersion = version
            onboardingSteps = ctx.slots.entries('settings.onboarding')
              .map(e => ({
                /* v8 ignore next -- list-slot registration requires id */
                id: e.options.id ?? '',
                order: e.options.order ?? 0,
              }))
              .sort((a, b) => a.order - b.order)
          }
          return onboardingSteps
        },
        subscribe: listener => ctx.slots.subscribe('settings.onboarding', listener),
      },
    },
  })
  const windowInjected = (): SettingsWindowInjected => ({
    closeWindow: () => { layout.closeSettings() },
    setActiveSection,
    hooks: {
      activeSection: {
        getSnapshot: () => activeSnapshot,
        subscribe: (listener) => {
          sectionWatchers.add(listener)
          return () => { sectionWatchers.delete(listener) }
        },
      },
      sections: {
        getSnapshot: () => {
          const version = ctx.slots.getVersion('settings.section')
          const revision = ctx.locale.getSnapshot().revision
          if (version !== rowsVersion || revision !== rowsRevision) {
            rowsVersion = version
            rowsRevision = revision
            rows = ctx.slots.entries('settings.section')
              .map(e => ({
                /* v8 ignore next -- list-slot registration requires id (SlotCore rejects an entry without one) */
                id: e.options.id ?? '',
                order: e.options.order ?? 0,
                label: resolveSlotLabel(e.options.label) ?? '',
              }))
              .sort((a, b) => a.order - b.order)
          }
          return rows
        },
        subscribe: (listener) => {
          const offLedger = ctx.slots.subscribe('settings.section', listener)
          const offLocale = ctx.locale.subscribe(listener)
          return () => {
            offLedger()
            offLocale()
          }
        },
      },
    },
  })
  // The settings shell reads this host's configuration, so it follows access to its description.
  ctx.remoteAccess.whenAccess('settings/describe', () =>
    ctx.slots.inject('sidebar.settings', () => {
      // The settings window is a non-modal WM pane, so the command toggles it
      // from anywhere outside a modal.
      const disposeCommand = ctx.shortcuts.register({
        id: 'settings.open' as ShortcutCommandId, label: () => t('shortcut.open'), aliases: ['settings', 'preferences'],
        defaults: {
          'desktop:macos': { code: 'Comma', modifiers: ['primary'] },
          'desktop:windows': { code: 'Comma', modifiers: ['primary'] },
          'desktop:linux': { code: 'Comma', modifiers: ['primary'] },
          'web:macos': { code: 'Comma', modifiers: ['primary', 'alt'] },
          'web:windows': { code: 'Comma', modifiers: ['primary', 'alt'] },
        },
        regions: ['page', 'editable', 'terminal'], modals: [],
        resolve: ({ modal }) => {
          if (modal !== null) return { status: 'blocked', reason: 'modal' }
          return { status: 'handled', run: () => { layout.toggleSettings() } }
        },
      })

      const disposeSlot = ctx.slots.register({
        name: 'sidebar.settings',
        locale: NS,
        children: {
          'settings.trigger': { kind: 'single', scope: 'root' },
          'settings.onboarding': { kind: 'list', scope: 'root' },
        },
        inject: rootInjected,
      }, SettingsRoot)
      return () => { disposeCommand(); disposeSlot() }
    }))

  ctx.remoteAccess.whenAccess('settings/describe', () => ctx.slots.inject('shell.topbar.right', () => ctx.slots.register({
    name: 'shell.topbar.right', id: 'settings-account', order: 100,
    children: { 'settings.launcher': { kind: 'single', scope: 'root' } },
    inject: rootInjected,
  }, SettingsAccountLauncher)))

  ctx.slots.inject('settings.view', () => ctx.slots.register({
    name: 'settings.view',
    locale: NS,
    children: {
      'settings.header': { kind: 'single', scope: 'root' },
      'settings.action': { kind: 'list', scope: 'root' },
      'settings.section': { kind: 'list', scope: 'root' },
    },
    inject: windowInjected,
  }, SettingsWindow))

  ctx.slots.inject('settings.trigger', () =>
    ctx.slots.register({ name: 'settings.trigger', locale: NS }, TriggerContent))
  ctx.slots.inject('settings.header', () =>
    ctx.slots.register({ name: 'settings.header', locale: NS }, HeaderContent))
  if (documentInjected !== undefined) {
    ctx.slots.inject('settings.action', () => ctx.slots.register({
      name: 'settings.action',
      id: 'open-document',
      order: 0,
      locale: NS,
      inject: documentInjected,
    }, SettingsDocumentAction))
  }
  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: 'general',
    order: 0,
    label: () => t('general.nav'),
    locale: NS,
    children: { 'settings.general.item': { kind: 'list', scope: 'root' } },
  }, GeneralSection))
  // The page's module system applies no plugin update from another Host release; this dialog offers the reload.
  const releasePromptInjected = (): HostReleasePromptInjected => ({
    dismissRelease: () => { ctx.modules.entries.dismissRelease() },
    reloadPage: () => { globalThis.location.reload() },
    hooks: { releaseChange: ctx.modules.entries.releaseChange },
  })
  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay', id: 'host-release-change', locale: NS, inject: releasePromptInjected,
  }, HostReleasePrompt))
}
