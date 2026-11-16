/** Operation-local authority for probing exact approved child routes. */
import { AgentRouteDeniedError } from '@deepseek-ai/dsh-agent'
import type { AllowedModelRoute } from './model-selection.ts'

/** A captured approved list and the synchronous admission required before and after each probe. */
export interface ApprovedRouteCapture {
  readonly routes: readonly Readonly<AllowedModelRoute>[]
  /** Reject stale authority or a route outside the captured approved list. */
  check(route: Readonly<AllowedModelRoute>): void
}

/**
 * Construct one probe capability after the Settings owner captured its identity and revision.
 * @param routes - the owner's reconciled approved routes.
 * @param assertCurrent - checks the captured Agent entry, Settings owner and revision.
 * @returns an immutable route list and synchronous admission check.
 */
export function createApprovedRouteCapture(
  routes: readonly AllowedModelRoute[], assertCurrent: () => void,
): ApprovedRouteCapture {
  const frozen = Object.freeze(routes.map(route => Object.freeze({ provider: route.provider, model: route.model })))
  return Object.freeze({
    routes: frozen,
    check(route: Readonly<AllowedModelRoute>): void {
      assertCurrent()
      const { provider, model } = route
      assertCurrent()
      if (!frozen.some(item => item.provider === provider && item.model === model)) {
        throw new AgentRouteDeniedError(`child LLM route "${provider}/${model}" is not allowed for this Session`)
      }
      assertCurrent()
    },
  })
}
