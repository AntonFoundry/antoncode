// @vitest-environment jsdom
/** The default goal-round control over the Host's `goal` configuration. */

import { describe, expect, it, vi } from 'vitest'
import type { SettingsFormScope } from '@deepseek-ai/dsh-client-ui-primitives'
import { GoalRoundsController, GOAL_NS, type GoalRoundsSettings } from '../src/client/goal-rounds-controller.ts'

function scope(): SettingsFormScope<GoalRoundsSettings> {
  return {
    getSnapshot: () => ({
      status: 'ready' as const,
      value: { defaultMaxGoalRounds: 20 },
      base: {},
      user: {},
      writable: true,
      revision: 1,
    }),
    subscribe: () => () => {},
    mutate: vi.fn(() => Promise.resolve(true)),
  }
}

describe('GoalRoundsController', () => {
  it('targets the goal namespace', () => {
    expect(GOAL_NS).toBe('goal')
  })

  it('exposes the accepted value and the staged form actions', () => {
    const controller = new GoalRoundsController(scope())
    const face = controller.inject()
    expect(Object.keys(face.hooks)).toEqual(['goalRounds'])
    expect(face.hooks.goalRounds.getSnapshot()).toMatchObject({
      available: true,
      writable: true,
      defaultMaxGoalRounds: { text: '20', invalid: false },
    })
    controller.dispose()
  })

  it('accepts only positive safe integers and a clear', () => {
    const controller = new GoalRoundsController(scope())
    const face = controller.inject()
    face.edit('defaultMaxGoalRounds', '0')
    expect(face.hooks.goalRounds.getSnapshot().invalid).toBe(true)
    face.edit('defaultMaxGoalRounds', '12')
    expect(face.hooks.goalRounds.getSnapshot().invalid).toBe(false)
    face.save()
    face.resetField('defaultMaxGoalRounds')
    controller.dispose()
  })
})
