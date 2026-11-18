/** Sidebar feedback action using the account-owned contact destination. */
import { IconPaperPlaneOutlineMedium, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import css from './FeedbackAction.module.css'

/** Render the localized feedback action. @param props - contact action and locale. @returns the footer button. */
export function FeedbackAction({ contactUs, t }: PropsRuntime<'sidebar.footer.action'> & PropsLocale<'settings.account'> & InjectFace<{ contactUs: () => void }>) {
  return <Tooltip label={t('contactUs')}><button type="button" className={css.button} aria-label={t('contactUs')} onClick={contactUs}><IconPaperPlaneOutlineMedium size={16} /></button></Tooltip>
}
