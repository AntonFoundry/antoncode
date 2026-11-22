/** General Settings control for the default automatic goal round cap. */

import { SettingsValueField } from '@deepseek-ai/dsh-client-ui-primitives'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type { GoalRoundsCardFace, GoalRoundsCardState } from './goal-rounds-controller.ts'
import css from './GoalRoundsRow.module.css'

/** Props the renderer binds for this settings row. */
export type GoalRoundsRowProps =
  PropsRuntime<'settings.general.item'>
  & PropsLocale<'settings'>
  & InjectFace<GoalRoundsCardFace>

/**
 * Render the staged goal-round default with its save and reset actions.
 * @param props - locale copy, form snapshot, and page actions.
 * @returns the General Settings row.
 */
export function GoalRoundsRow(props: GoalRoundsRowProps) {
  const state = props.useGoalRounds(snapshot => snapshot)
  return (
    <div className={css.row}>
      <SettingsValueField
        id="settings-goal-default-rounds"
        label={props.t('goalRounds.title')}
        hint={props.t('goalRounds.description')}
        overriddenLabel={props.t('goalRounds.overridden')}
        resetLabel={props.t('goalRounds.reset')}
        invalidLabel={props.t('goalRounds.invalid')}
        numeric
        disabled={!state.writable || state.saving}
        {...state.defaultMaxGoalRounds}
        onEdit={(text) => { props.edit('defaultMaxGoalRounds', text) }}
        onReset={() => { props.resetField('defaultMaxGoalRounds') }}
      />
      <div className={css.actions}>
        <button type="button" disabled={!state.dirty || !state.writable || state.saving || state.invalid} onClick={() => { void props.save() }}>
          {props.t(state.saving ? 'goalRounds.saving' : 'goalRounds.save')}
        </button>
        <button type="button" disabled={!state.dirty || state.saving} onClick={() => { props.discard() }}>
          {props.t('goalRounds.discard')}
        </button>
      </div>
      {state.failed && <p role="alert">{props.t('goalRounds.failed')}</p>}
    </div>
  )
}

/** Snapshot type exported for registration-time typing. */
export type { GoalRoundsCardState }
