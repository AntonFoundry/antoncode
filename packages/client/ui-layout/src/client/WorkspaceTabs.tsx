import { useEffect, useRef } from 'react'
import type { TranslateNS } from '@deepseek-ai/dsh-client-locale/client'
import { IconCloseOutlineMedium } from '@deepseek-ai/dsh-client-ui-primitives'
import css from './WmFrame.module.css'

/** Restore the open workspace IDs; the workspace catalog supplies their labels. */
export function readOpenWorkspaceTabs(): string[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem('dsh.layout.openWorkspaces') ?? '[]')
    if (Array.isArray(saved)) return [...new Set(saved.filter((id): id is string => typeof id === 'string'))]
  } catch (_unreadableStorage) { /* Start with the current workspace. */ }
  return []
}

interface Props {
  workspaces: readonly { readonly workspaceId: string; readonly title: string }[]
  activeId: string | undefined
  onSelect: (id: string) => void
  onClose: (id: string) => void
  onOpen: () => void
  t: TranslateNS<'layout.workspaces'>
}

/** The open workspace views above the shared layout surface. */
export function WorkspaceTabs({ workspaces, activeId, onSelect, onClose, onOpen, t }: Props) {
  const selected = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    selected.current?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  }, [activeId])

  return (
    <nav className={css.workspaceBar} aria-label={t('workspaces')}>
      <div className={css.tabStrip}>
        {activeId === undefined && <span className={css.workspaceCurrent}>{t('ungrouped')}</span>}
        {workspaces.map(({ workspaceId, title }) => (
          <div key={workspaceId} className={css.workspaceTab} data-active={workspaceId === activeId || undefined}>
            <button type="button" className={css.workspaceSelect} aria-current={workspaceId === activeId || undefined}
              ref={workspaceId === activeId ? selected : undefined} title={title} onClick={() => { onSelect(workspaceId) }}>
              {title}
            </button>
            <button type="button" className={css.workspaceClose} aria-label={`${t('close')} ${title}`} title={t('close')}
              onClick={() => { onClose(workspaceId) }}><IconCloseOutlineMedium size={14} /></button>
          </div>
        ))}
      </div>
      <button type="button" className={css.workspaceOpen} onClick={onOpen}>
        {t('open')}
      </button>
    </nav>
  )
}
