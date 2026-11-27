/** Browser guide entry: the standard card plus an address field that opens the page directly. */
import { useId, useState, type FormEvent, type ReactNode } from 'react'
import type { ShortcutCatalogEntry } from '@deepseek-ai/dsh-client-shortcuts/client'
import type { HostObservable, InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { GuideArtworkBrowser, ShortcutKeys } from '@deepseek-ai/dsh-client-ui-primitives'
import type {} from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import { parseBrowserAddress, type BrowserAddressFailure } from './browser/url.ts'
import { BROWSER_KIND } from './definition.tsx'
import type {} from './locales.ts'
import css from './BrowserGuide.module.css'

/** Shortcut catalog used to show the card's effective binding. */
export interface BrowserGuideInjected {
  readonly hooks: { readonly shortcuts: HostObservable<readonly ShortcutCatalogEntry[]> }
}

/** Guide entry props: owner card copy, tab actions, and the shortcut catalog. */
export type BrowserGuideProps = PropsRuntime<'sidebar.right.tab.guide.entry'> & PropsLocale<'sidebarBrowser'> & InjectFace<BrowserGuideInjected>

/**
 * Render the Browser card and its address field. Submitting a valid address replaces the guide with a
 * Browser tab that loads it; the tab re-validates the address, so a refusal here only avoids opening an empty tab.
 * @param props - guide copy, enclosing tab actions, and shortcut catalog.
 * @returns the card and the address form.
 */
export function BrowserGuide({ title, description, kind, useTabInfo, useShortcuts, t }: BrowserGuideProps): ReactNode {
  const shortcut = useShortcuts(entries => entries.find(entry => entry.id === 'browser.new'))
  const { tab } = useTabInfo()
  const [draft, setDraft] = useState('')
  const [failure, setFailure] = useState<BrowserAddressFailure | undefined>(undefined)
  const errorId = useId()
  const submit = (event: FormEvent): void => {
    event.preventDefault()
    const result = parseBrowserAddress(draft, globalThis.location.origin)
    if (!result.ok) { setFailure(result.reason); return }
    tab.actions.openTab(BROWSER_KIND, { replaceTab: true, params: { url: result.target.url } })
  }
  return <div className={css.root}>
    <button type="button" className={css.card} data-sidebar-right-guide-entry={kind} aria-keyshortcuts={shortcut?.aria}
      onClick={() => { tab.actions.openTab(BROWSER_KIND, { replaceTab: true }) }}>
      <span className={css.icon}><GuideArtworkBrowser size={description === undefined ? 22 : 26} /></span>
      <span className={css.text}>
        <span className={css.title}>{title}</span>
        {description !== undefined && <span className={css.description}>{description}</span>}
      </span>
      {shortcut !== undefined && shortcut.keys.length > 0 && <ShortcutKeys keys={shortcut.keys} />}
    </button>
    <form className={css.form} onSubmit={submit} noValidate>
      <input className={css.address} type="text" inputMode="url" autoComplete="off" spellCheck={false}
        value={draft} placeholder={t('address.placeholder')} aria-label={t('address.placeholder')}
        aria-invalid={failure !== undefined} aria-describedby={failure === undefined ? undefined : errorId}
        onChange={(event) => { setDraft(event.target.value); setFailure(undefined) }} />
      <button type="submit" className={css.go}>{t('go')}</button>
    </form>
    {failure !== undefined && <span id={errorId} role="alert" className={css.error}>{t(`error.${failure}`)}</span>}
  </div>
}
