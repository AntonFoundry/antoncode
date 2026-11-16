/** Host-owned opt-in setting for model-selectable subagent delegation. */
import type { Fiber, Volatile } from '@deepseek-ai/cordis'

import { Context, FiberState, Service } from '@deepseek-ai/cordis'
import { volatileRevision } from '@deepseek-ai/cosmokit'
import z from '@deepseek-ai/schemastery'
import type { Session } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import { parentAgentOptionsForDelegation } from '@deepseek-ai/dsh-subagent'
// Type-only: the Loader's `loader/volatile-update` event, which reports Settings edits to the running fiber.
import type {} from '@deepseek-ai/cordis-plugin-loader'
import { createApprovedRouteCapture, type ApprovedRouteCapture } from './approved-route-capture.ts'
import { approvedRouteRevisionProjection } from './approved-route-revision.ts'
import {
  subagentModelSelectionPolicy,
  subagentModelSelectionProjectionDefinition,
} from './model-selection-state.ts'
import {
  AllowedModelRouteSchema,
  assertAllowedModelRoutes,
  modelRouteKey,
  type AllowedModelRoute,
} from './model-selection.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** User preference recorded into every live Agent Session. */
    subagentModelSelection: SubagentModelSelectionConfig
  }
}

/** Stored user preference; the shipped composition defaults it off. */
export interface SubagentModelSelectionSettings {
  /** Whether live Sessions receive model selection. */
  enabled: boolean
  /** Exact child LLM routes offered to live Sessions. */
  allowedModels: AllowedModelRoute[]
}

/** Optional deployment base for the preference. */
export interface Config {
  /** Initial enabled state inherited when the user document does not override it. */
  enabled: Volatile<boolean>
  /** Initial route list inherited when the user document does not override it. */
  allowedModels: Volatile<AllowedModelRoute[]>
}

/** Whether two recorded or desired route lists authorize the same routes in the same order. */
function sameRoutes(
  recorded: readonly AllowedModelRoute[] | undefined,
  desired: readonly AllowedModelRoute[] | undefined,
): boolean {
  if (recorded === undefined || desired === undefined) return recorded === desired
  return recorded.length === desired.length
    && recorded.every((route, index) => {
      const other = desired[index]
      return other !== undefined && modelRouteKey(route) === modelRouteKey(other)
    })
}

/**
 * Host settings owner that keeps every live Agent Session's recorded authorization equal to the current Settings.
 * It records on Agent publication (fresh, resumed, seeded, and child Sessions alike) before the first model request,
 * where invalid Settings reject publication. On activation and after each Settings edit it records for every live
 * Agent; invalid Settings then revoke live authorizations, and a Session whose append fails is logged and skipped.
 */
export class SubagentModelSelectionConfig extends Service {
  static inject = ['sessionProjections', 'agents']
  /** Process-local identity for replacement checks. */
  readonly identity: symbol = Symbol('subagent-model-selection')
  private policy: ProjectionHandle<AllowedModelRoute[] | null> | undefined
  private readonly unreconciled = new WeakSet<Session>()
  private revision = 0
  private policyRevision: ProjectionHandle<number> | undefined
  private readonly ownerFiber: Fiber

  static Config = z.object({
    enabled: z.boolean().default(false).volatile(),
    allowedModels: z.array(AllowedModelRouteSchema).default([]).volatile(),
  })

  constructor(ctx: Context, private config: Config) {
    super(ctx, 'subagentModelSelection')
    this.ownerFiber = ctx.fiber
  }

  protected async [Service.init](): Promise<void> {
    const ctx = this.ctx
    const unreconciled = this.unreconciled
    const revisionReady = ctx.sessionProjections.register(approvedRouteRevisionProjection)
    const policyReady = ctx.sessionProjections.register(subagentModelSelectionProjectionDefinition)
    const admissionReady = Promise.all([policyReady, revisionReady]).then(async ([policy, policyRevision]) => {
      ctx.fiber.assertActive()
      await ctx.inject(['subagents'], (guardCtx) => {
        guardCtx.subagents.registerModelSwitchGuard(guardCtx, (parent, _child, selection) => {
          const initial = parent === undefined ? this.authorizedRoutes() : this.routesFor(parent)
          return () => {
            if (parent === undefined) {
              if (initial === undefined && this.authorizedRoutes() === undefined) return
              throw new Error('cannot authorize child model switch without its live direct parent')
            }
            const routes = this.routesFor(parent)
            if (routes === undefined && initial === undefined) return
            if (routes?.some(route => route.provider === selection.provider && route.model === selection.model)) return
            throw new Error(`child LLM route "${selection.provider}/${selection.model}" is not allowed for this Session`)
          }
        })
        guardCtx.subagents.registerContinuationGuard(guardCtx, (parent) => {
          const initiallyAuthorized = this.routesFor(parent) !== undefined
          return (child) => {
            const routes = this.routesFor(parent)
            const verify = (): void => {
              if (!sameRoutes(routes, this.routesFor(parent))) {
                throw new Error('child LLM route authorization changed during continuation evaluation')
              }
            }
            if (routes === undefined && !initiallyAuthorized) return verify
            const selection = child.model.current()
            if (selection === undefined) {
              throw new Error('cannot authorize child LLM route: this child does not expose an effective provider and model')
            }
            const { provider, model } = selection
            if (routes?.some(route => route.provider === provider && route.model === model)) return verify
            throw new Error(`child LLM route "${provider}/${model}" is not allowed for this Session`)
          }
        })
        guardCtx.subagents.registerActivationGuard(guardCtx, (spec, provider) => {
          const session = spec.request.parent.session
          const initiallyAuthorized = subagentModelSelectionPolicy(policy, session) !== undefined
          const baseline = provider.prepareContinuable !== undefined
            ? parentAgentOptionsForDelegation(spec.request.parent)
            : provider.capabilities.agentOptions ? provider.agentRouteDefaults : undefined
          // External backends without agentOptions do not expose their execution route.
          const requested = provider.capabilities.agentOptions ? spec.request.agentOptions : undefined
          const routeProvider = requested?.provider ?? baseline?.provider
          const model = requested?.model ?? baseline?.model
          return (child) => {
            if (unreconciled.has(session)) {
              throw new Error('cannot authorize child LLM route: this Session model-selection policy could not be recorded; retry after Settings are recorded successfully')
            }
            const effective = child?.model.current()
            const effectiveProvider = effective?.provider ?? routeProvider
            const effectiveModel = effective?.model ?? model
            const routes = subagentModelSelectionPolicy(policy, session)
            if (routes === undefined && !initiallyAuthorized) return
            if (effectiveProvider === undefined || effectiveModel === undefined) {
              throw new Error('cannot authorize child LLM route: this backend does not expose an effective provider and model')
            }
            if (routes?.some(route => route.provider === effectiveProvider && route.model === effectiveModel)) return
            throw new Error(`child LLM route "${effectiveProvider}/${effectiveModel}" is not allowed for this Session`)
          }
        })
      })
      ctx.fiber.assertActive()
      return { policy, policyRevision }
    })
    ctx.on('agent/created', async ({ agent }) => {
      const { policy } = await admissionReady
      ctx.fiber.assertActive()
      record(policy, agent.session, this.authorizedRoutes())
    })
    const { policy, policyRevision } = await admissionReady
    ctx.fiber.assertActive()
    this.policy = policy
    this.policyRevision = policyRevision
    ctx.effect(() => () => { this.policy = undefined; this.policyRevision = undefined }, 'subagentModelSelection.policy')
    const recordLive = (): void => {
      this.revision++
      let desired: AllowedModelRoute[] | undefined
      let valid = true
      try {
        desired = this.authorizedRoutes()
      } catch (error: unknown) {
        valid = false
        // Invalid Settings revoke recorded selection and block new starts.
        ctx.logger.warn(`subagent model selection settings are invalid; revoking model selection in live Sessions: ${String(error)}`)
      }
      for (const agent of ctx.agents.list()) {
        try {
          record(policy, agent.session, desired)
          if (valid) unreconciled.delete(agent.session)
          else unreconciled.add(agent.session)
        } catch (error: unknown) {
          unreconciled.add(agent.session)
          // One rejected append must not keep the remaining live Sessions on a stale policy.
          ctx.logger.warn(`subagent model selection policy was not recorded in session "${agent.id}": ${String(error)}`)
        }
      }
    }
    ctx.on('loader/volatile-update', recordLive)
    recordLive()
  }

  /** Refuse an operation once any owning fiber begins unloading. */
  private assertOwnerActive(): void {
    let fiber = this.ownerFiber
    while (true) {
      fiber.assertActive()
      if (fiber.state !== FiberState.ACTIVE && fiber.state !== FiberState.LOADING) {
        throw new Error('approved child route authorization owner is not active')
      }
      const parent = fiber.parent.fiber
      if (parent === fiber) return
      fiber = parent
    }
  }

  /**
   * Capture one reconciled, enabled approved-route policy for asynchronous candidate probes.
   * Changes to either Settings reference and committed policy events invalidate the capture,
   * even when the prior values return. Owner disposal, Agent or runtime-owner replacement,
   * and reconciliation failures also reject.
   * The caller must check the exact candidate immediately before and after every await and
   * again at its own final cutoff. The caller owns its cancellation and lifecycle checks;
   * this does not bind LLM adapter identity or dispatch.
   * @param agent - exact live calling Agent whose Settings authorization is captured.
   * @returns immutable approved routes and a synchronous candidate check.
   * @throws when the Settings owner or enabled authorization is unavailable.
   */
  captureApprovedRoutes(agent: Agent): ApprovedRouteCapture {
    this.ctx.fiber.assertActive()
    this.assertOwnerActive()
    const checkIdentity = this.ctx.agents.captureLiveIdentity(agent)
    const enabledRef = this.config.enabled
    const allowedModelsRef = this.config.allowedModels
    const enabledRevision = volatileRevision(enabledRef)
    const allowedModelsRevision = volatileRevision(allowedModelsRef)
    const routes = this.routesFor(agent)
    if (routes === undefined) throw new Error('approved child route authorization is disabled')
    const policyRevision = this.policyRevision
    if (policyRevision === undefined) throw new Error('approved child route authorization is unavailable')
    const revision = this.revision
    const captureEnd = agent.session.seq
    const sessionRevision = policyRevision.stateOf(agent.session)
    if (!Number.isSafeInteger(sessionRevision) || sessionRevision < -1 || sessionRevision >= captureEnd) {
      throw new Error('approved child route authorization revision is invalid')
    }
    const assertCurrent = (): void => {
      this.ctx.fiber.assertActive()
      this.assertOwnerActive()
      if (this.ctx.get('subagentModelSelection')?.identity !== this.identity) {
        throw new Error('approved child route authorization owner changed during operation')
      }
      checkIdentity()
      if (this.config.enabled !== enabledRef || this.config.allowedModels !== allowedModelsRef
        || volatileRevision(enabledRef) !== enabledRevision || volatileRevision(allowedModelsRef) !== allowedModelsRevision
        || this.revision !== revision || policyRevision.stateOf(agent.session) !== sessionRevision) {
        throw new Error('approved child route authorization changed during operation')
      }
      if (!sameRoutes(routes, this.routesFor(agent))) throw new Error('approved child route authorization is unavailable')
      checkIdentity()
      if (this.config.enabled !== enabledRef || this.config.allowedModels !== allowedModelsRef
        || volatileRevision(enabledRef) !== enabledRevision || volatileRevision(allowedModelsRef) !== allowedModelsRevision
        || this.revision !== revision || policyRevision.stateOf(agent.session) !== sessionRevision) {
        throw new Error('approved child route authorization changed during operation')
      }
    }
    assertCurrent()
    return createApprovedRouteCapture(routes, assertCurrent)
  }

  /**
   * Read the current, durably reconciled authorization for an exact live Agent.
   * @param agent - live Agent whose Session owns the authorization.
   * @returns detached approved routes, or undefined when selection is disabled.
   * @throws when Settings or the Session decision is invalid, stale, or unavailable.
   */
  routesFor(agent: Agent): readonly AllowedModelRoute[] | undefined {
    this.ctx.fiber.assertActive()
    if (this.ctx.agents.get(agent.id) !== agent || this.policy === undefined || this.unreconciled.has(agent.session)) {
      throw new Error('subagent model-selection authorization is not available for this Agent')
    }
    const desired = this.authorizedRoutes()
    const recorded = subagentModelSelectionPolicy(this.policy, agent.session)
    if (!sameRoutes(recorded, desired)) throw new Error('subagent model-selection authorization is not reconciled for this Session')
    return recorded
  }

  /**
   * Read the current Settings authorization.
   * @returns detached exact routes, or undefined when selection is disabled.
   */
  private authorizedRoutes(): AllowedModelRoute[] | undefined {
    const enabled = this.config.enabled.get()
    const allowedModels = this.config.allowedModels.get()
    assertAllowedModelRoutes(allowedModels)
    if (enabled && allowedModels.length === 0) {
      throw new Error('enabled subagent model selection requires at least one allowed model')
    }
    return enabled ? allowedModels.map(route => ({ ...route })) : undefined
  }

}

/**
 * Append the desired authorization when it differs from the Session's recorded one.
 * Revocation is recorded as an empty list only when the Session has a recorded authorization.
 */
function record(
  policy: ProjectionHandle<AllowedModelRoute[] | null>,
  session: Session,
  desired: AllowedModelRoute[] | undefined,
): void {
  if (sameRoutes(subagentModelSelectionPolicy(policy, session), desired)) return
  session.append('subagent/model-selection-policy', { allowedModels: desired ?? [] })
}

export const name = 'subagent-model-selection-settings'
export default SubagentModelSelectionConfig
