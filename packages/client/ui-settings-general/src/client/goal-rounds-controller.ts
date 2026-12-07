/** Staged form over the Host's `goal` configuration section. */

import type { SnapshotStore } from '@deepseek-ai/dsh-client-store'
import {
  SettingsFormModel, settingsNumberField,
  type SettingsFieldState, type SettingsFormActions, type SettingsFormScope, type SettingsFormShell,
} from '@deepseek-ai/dsh-client-ui-primitives'

/** Namespace of the goal service's deployment defaults. */
export const GOAL_NS = 'goal'

/** The setting this row edits. */
export interface GoalRoundsSettings {
  /** Rounds used when a new goal omits its own cap. */
  defaultMaxGoalRounds?: number
}

/** Effective, staged, and write state rendered by the row. */
export interface GoalRoundsCardState extends SettingsFormShell {
  defaultMaxGoalRounds: SettingsFieldState
}

/** Actions the row receives from the registration face. */
export interface GoalRoundsCardFace extends SettingsFormActions {
  hooks: {
    /** Bound by the renderer as useGoalRounds. */
    goalRounds: SnapshotStore<GoalRoundsCardState>
  }
}

/** Bound staged form and its snapshot source. */
export class GoalRoundsController {
  private readonly form: SettingsFormModel<GoalRoundsSettings>
  private readonly store: SnapshotStore<GoalRoundsCardState>

  /** @param scope - bound settings scope for the `goal` namespace. */
  constructor(scope: SettingsFormScope<GoalRoundsSettings>) {
    const positiveInteger = settingsNumberField('defaultMaxGoalRounds')
    this.form = new SettingsFormModel(scope, [{
      ...positiveInteger,
      parse: (text) => {
        const write = positiveInteger.parse(text)
        if (write?.kind !== 'set') return write
        const value: unknown = write.value
        return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && !Object.is(value, -0) ? write : undefined
      },
    }])
    this.store = this.form.bind(() => ({ ...this.form.shell(), defaultMaxGoalRounds: this.form.field('defaultMaxGoalRounds') }))
  }

  /**
   * Expose the goal-round setting to the registered row.
   * @returns the row’s store and form actions.
   */
  inject(): GoalRoundsCardFace {
    return { hooks: { goalRounds: this.store }, ...this.form.actions() }
  }

  /** Release accepted-value subscriptions. */
  dispose(): void { this.form.dispose() }
}
