/** Host-owned opt-in setting for model-selectable subagent delegation. */
import type { Volatile } from '@deepseek-ai/cordis'

import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Session } from '@deepseek-ai/dsh-session'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import { parentAgentOptionsForDelegation } from '@deepseek-ai/dsh-subagent'
// Type-only: the Loader's `loader/volatile-update` event, which reports Settings edits to the running fiber.
import type {} from '@deepseek-ai/cordis-plugin-loader'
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
  private policy: ProjectionHandle<AllowedModelRoute[] | null> | undefined
  private readonly unreconciled = new WeakSet<Session>()

  static Config = z.object({
    enabled: z.boolean().default(false).volatile(),
    allowedModels: z.array(AllowedModelRouteSchema).default([]).volatile(),
  })

  constructor(ctx: Context, private config: Config) {
    super(ctx, 'subagentModelSelection')
  }

  protected async [Service.init](): Promise<void> {
    const ctx = this.ctx
    const unreconciled = this.unreconciled
    const policyReady = ctx.sessionProjections.register(subagentModelSelectionProjectionDefinition)
    const admissionReady = policyReady.then(async (policy) => {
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
      return policy
    })
    ctx.on('agent/created', async ({ agent }) => {
      const policy = await admissionReady
      ctx.fiber.assertActive()
      record(policy, agent.session, this.authorizedRoutes())
    })
    const policy = await admissionReady
    ctx.fiber.assertActive()
    this.policy = policy
    ctx.effect(() => () => { this.policy = undefined }, 'subagentModelSelection.policy')
    const recordLive = (): void => {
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
