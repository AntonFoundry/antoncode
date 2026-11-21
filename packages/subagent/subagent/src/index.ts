/**
 * Service Definition for the subagent capability seam (`ctx.subagents`): a named-provider registry plus a
 * capability-validating asynchronous start API. Providers establish a
 * child before returning its run, so fulfillment is the single publication and
 * ownership-transfer boundary.
 *
 * Multiple providers coexist: each registers under a unique name and callers
 * select one by name.
 *
 * This package owns the Service Definition role of the capability seam. Service Providers
 * (`@deepseek-ai/dsh-subagent-spawn-in-process`, `-fork`, `-acp`) and the model-facing
 * consumer (`@deepseek-ai/dsh-tool-subagent`) are separate packages.
 *
 * `startActivation` establishes every child under the activation manager, which
 * owns execution, result delivery, and resource release. Local providers seed
 * resumable Agents; external providers return a single execution handle.
 * `sendMessage` steers between adjacent local Agents without exposing
 * whether a child is resident. Discovery combines real child Sessions with
 * parent-owned records for external executions.
 * Direct discovery reads parent catalogs; descendants recursively read reachable
 * child catalogs. External entries are leaves without local Sessions.
 *
 * Same-process providers are trusted typed collaborators. Requests, provider
 * descriptors, results, and lifecycle payloads are borrowed immutable values;
 * serialization and hostile-input validation belong at real process, worker,
 * persistence, and model boundaries.
 *
 * @module @deepseek-ai/dsh-subagent
 */
import type { Volatile } from '@deepseek-ai/cordis'

import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-working-directory'
import type {} from '@deepseek-ai/dsh-attachment'
import { scopeTarget } from '@deepseek-ai/dsh-scope'
import type { Scoped } from '@deepseek-ai/dsh-scope'
import { assertObjectJsonSchema } from '@deepseek-ai/dsh-tools'
import type { ContentBlock, MessageId, MessageSource } from '@deepseek-ai/dsh-llm'
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { canonicalClientTimeZone } from '@deepseek-ai/dsh-util-time'
import { Remote, RemoteError, TypertRemoteService, principalOf, type Principal } from '@deepseek-ai/dsh-typert-protocol'
import {
  rejectPrompt, validateControlRequest,
} from './control.ts'
import type {
  SubagentCatalogDismissReceipt,
  SubagentCatalogDismissRequest,
  SubagentDelivery,
  SubagentInterruptReceipt,
  SubagentPromptReceipt,
  SubagentPromptRequest,
  SubagentPromptRequestId,
  SubagentResumeStalledReceipt,
} from './control-types.ts'
import type {
  ContinuableCreateRequest,
  ContinuableCreateSpec,
  SubagentCapabilities,
  SubagentActivation,
  SubagentActivationSpec,
  SubagentActivationGuard,
  SubagentContinuationGuard,
  SubagentModelSwitchGuard,
  SubagentInterruptAuthority,
  SubagentProvider,
  SubagentRunEndInfo,
  SubagentRunInfo,
  SubagentSendMessageOptions,
  SubagentStartRequest,
} from './types.ts'
import { SubagentError } from './error.ts'
import { assertSubagentMaxDepth } from './depth.ts'
import { createActivationObserver, createLifecycleEmitter } from './lifecycle.ts'
import type { ActivationObserver, LifecycleEmitter } from './lifecycle.ts'
import SubagentManager from './manager.ts'
import { ManagedSubjects } from './managed-subject.ts'
import { listChildren as listSubagentChildren, listDescendants as listSubagentDescendants } from './list-children.ts'
import type { SubagentDescendantListEntry } from './list-children.ts'
import { dismissCatalogChild as runCatalogDismissal } from './dismiss-child.ts'
import { installSubagentArchiveAdmission } from './archive-admission.ts'
import type { SubagentCatalogEntry } from './projection-types.ts'
import {
  subagentIdentityProjectionDefinition, subagentOutcomeProjectionDefinition,
  subagentTimingProjectionDefinition,
} from './projection.ts'
import { subagentCatalogProjectionDefinition } from './catalog.ts'
import { deliverSubagentPrompt } from './internal.ts'
import { resumeStalledDescendants } from './resume-tree.ts'
import type { ResumeTreeOptions, SubagentResumeReport } from './resume-tree.ts'

export type {} from './catalog.ts'
export * from './out-of-process.ts'
export { AssistantOutputFold, finalAssistantOutput } from './assistant-output.ts'
export { SubagentRunId } from './types.ts'
export type {
  ContinuableCreateRequest,
  ContinuableCreateSpec,
  SubagentCapabilities,
  SubagentActivation,
  SubagentActivationSpec,
  SubagentActivationGuard,
  SubagentContinuationGuard,
  SubagentModelSwitchGuard,
  SubagentInterruptAuthority,
  SubagentProvider,
  SubagentResult,
  SubagentRun,
  SubagentSendMessageOptions,
  SubagentStartRequest,
  ResolvedSubagentStartRequest,
  SubagentStopReason,
  SubagentStopReasonMap,
} from './types.ts'
export {
  foldSubagentDescriptor,
  snapshotSubagentDescriptor,
  SUBAGENT_DESCRIPTOR_VERSION,
} from './descriptor.ts'
export type {
  ContinuableSubagentDescriptorData,
  ContinuableSubagentDescriptorInput,
  OneShotSubagentDescriptorData,
  SubagentDescriptorData,
} from './descriptor.ts'
export { SUBAGENT_MODEL_SELECTION_REQUEST_POLICY } from './request-policy.ts'
export { STRUCTURED_OUTPUT_TOOL } from './structured.ts'
export { SubagentError } from './error.ts'
export { assertSubagentMaxDepth, delegationDepthOf } from './depth.ts'
export { ORCHESTRATOR_ENCOURAGEMENT_GUIDANCE, scrubOrchestratorGuidance } from './encouragement.ts'
export {
  appendDelegatedPolicyOverrides,
  applyChildComposition,
  captureDelegatedPolicyOverrides,
  childSessionMeta,
  parentAgentOptionsForDelegation,
  resolveChildAgentOptions,
  resolveChildDepth,
  SubagentDepthError,
} from './child-agent.ts'
export type { ChildComposition, DelegatedPolicyOverrides } from './child-agent.ts'
export type { AgentMessageSource, SubagentSettledMessageSource } from './continuation-messages.ts'
export type * from './control-types.ts'
export type { SubagentDescendantListEntry } from './list-children.ts'
export { assessRestartRecovery, classifyChildTurns, RESUME_CONTINUATION_TEXT } from './resume-tree.ts'
export type {
  ChildTurnVerdict, RestartRecoveryBudget, RestartRecoveryVerdict, ResumeScope, ResumeSkipReason,
  ResumeTreeOptions, SettledReason, StalledCause, SubagentResumeReport,
} from './resume-tree.ts'

/** Exact live ancestor Agent authorizing one control operation on a child. */
export type SubagentAncestorAuthority = Extract<SubagentInterruptAuthority, { readonly kind: 'ancestor' }>
/** Authority under which one control operation on a live child is admitted. */
export type SubagentControlAuthority = SubagentInterruptAuthority
export type { SubagentRunEndInfo, SubagentRunInfo } from './types.ts'
export type {
  SubagentCatalogEntry, SubagentIdentityProjection, SubagentOutcomeProjection, SubagentTimingProjection,
} from './projection-types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    subagents: SubagentRuntime
  }

  interface Events {
    /**
     * A provider became resolvable in the registry.
     * @param provider - the registered provider.
     * @mode emit
     */
    'subagent/provider-added'(provider: SubagentProvider): void
    /**
     * A provider left the registry. Accepted runs remain holder-owned.
     * @param name - the provider name that no longer resolves.
     * @mode emit
     */
    'subagent/provider-removed'(name: string): void
    /**
     * A provider established a published child. For in-process providers,
     * `ctx.agents.get(info.id)` resolves during this notification.
     * Scope-filtered dispatch keys the carrier by the delegating parent, so a
     * parent-scoped listener observes only its own delegations. Paired with
     * `subagent/end`.
     * @param info - the provider and published child identity.
     * @mode emit
     */
    'subagent/start'(this: Scoped<SubagentRuntime>, info: SubagentRunInfo): void
    /**
     * A published child settled. Scope-filtered dispatch uses the same delegating
     * parent carrier as `subagent/start`, so the lifecycle pair reaches the
     * same scoped audience.
     * @param info - the run identity and terminal outcome.
     * @mode emit
     */
    'subagent/end'(this: Scoped<SubagentRuntime>, info: SubagentRunEndInfo): void
  }
}

/**
 * Durable attribution of one browser-authored follow-up. The Session
 * Controller declares this `user-rpc` message source and depends on this
 * package, so the fields are spelled here: `MessageSource`'s `user` member
 * accepts the record and the correlation id rides the durable message the
 * Client reconciles its optimistic prompt against.
 */
interface BrowserPromptSource {
  readonly kind: 'user'
  readonly rpcId: SubagentPromptRequestId
  readonly clientTimeZone?: string
  /** Caller that submitted this follow-up, written only when it is not the owner; absent means the owner. */
  readonly principal?: Principal
}

/** Host configuration for continuable subagent capacity. */
export interface Config {
  /** Maximum live children sharing uninterrupted continuable parent links; defaults to 8. */
  maxActiveSubagents: Volatile<number>
  /** Default delegation depth for tools without an explicit limit; defaults to 1. */
  maxDepth: Volatile<number>
  /**
   * Whether loading a stored Session revives children the stopped host left
   * mid-turn; defaults to `false` (opt-in). Deliberately stopped and dismissed
   * children stay stopped.
   */
  resumeOnRestart: Volatile<boolean>
  /** Oldest stall, in milliseconds, restart recovery still revives; defaults to 24 hours. */
  resumeOnRestartWindowMs: Volatile<number>
  /**
   * Attempts one host-stop chain may spend across restarts, counting recovery
   * turns and recorded LLM retry and failover attempts; defaults to 8, the
   * `llm-retry` failover default.
   */
  resumeOnRestartMaxAttempts: Volatile<number>
  /** Wall-clock milliseconds from the chain's first turn, host downtime included, after which recovery stops; defaults to 1 hour. */
  resumeOnRestartMaxElapsedMs: Volatile<number>
}

/** Named provider registry with managed activations, durable discovery, and local child messaging. */
export class SubagentRuntime extends TypertRemoteService {
  static Config = z.object({
    maxDepth: z.number().step(1).min(0).max(Number.MAX_SAFE_INTEGER).default(1).volatile(),
    maxActiveSubagents: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER).default(8).volatile(),
    resumeOnRestart: z.boolean().default(false).volatile(),
    resumeOnRestartWindowMs: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER).default(86_400_000).volatile(),
    resumeOnRestartMaxAttempts: z.number().step(1).min(1).max(64).default(8).volatile(),
    resumeOnRestartMaxElapsedMs: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER).default(3_600_000).volatile(),
  })
  static inject = ['workingDirectory', 'sessionProjections']
  /** Stable process-local identity for service replacement checks. */
  readonly identity: symbol = Symbol('subagents')
  private providers = new Map<string, SubagentProvider>()
  private readonly activationGuards = new Set<SubagentActivationGuard>()
  private activationGuardRevision = 0
  private readonly continuationGuards = new Set<SubagentContinuationGuard>()
  private continuationGuardRevision = 0
  private readonly modelSwitchGuards = new Set<SubagentModelSwitchGuard>()
  private readonly managedSubjects = new ManagedSubjects()
  private manager: SubagentManager | undefined
  private dismissTails = new Map<SessionId, Promise<void>>()
  /** Tail of the resume passes, so overlapping calls run one after another and the later sees the earlier's effects. */
  private resumeTail: Promise<unknown> = Promise.resolve()
  /**
   * The contained lifecycle-edge publisher. Built here because scoped dispatch
   * keys its carrier by this exact service instance, whose own context filter
   * composes into the carrier.
   */
  private readonly emitLifecycle: LifecycleEmitter

  constructor(ctx: Context, private config: Config) {
    super(ctx, 'subagents')
    this.emitLifecycle = createLifecycleEmitter(this.ctx, parent => scopeTarget(this, parent))
    ctx.inject(['agents'], (childCtx: Context) => {
      const manager = new SubagentManager(childCtx, {
        startExternal: (name, request) => {
          const provider = this.expectProvider(name) as SubagentProvider & Required<Pick<SubagentProvider, 'start'>>
          return provider.start(request)
        },
        prepareContinuable: (name, request) => this.prepareContinuable(name, request),
        observeActivation: (provider, childId, parent) => this.observeActivation(provider, childId, parent),
        captureContinuation: (parent, childId) => this.captureContinuation(parent, childId),
        registerManagedSubject: (owner, child, parent) => { this.managedSubjects.register(owner, child, parent) },
      }, () => this.config.maxActiveSubagents.get())
      this.manager = manager
      childCtx.effect(() => () => {
        /* v8 ignore else -- one injected binding owns the slot until its fiber disposes. */
        if (this.manager === manager) this.manager = undefined
      }, 'subagents.managerBinding()')
    })
    // Archive admission: this runtime is the owner that knows which live
    // children descend from a Session and how a parent stops them.
    ctx.inject(['agents'], (agentsCtx: Context) => { installSubagentArchiveAdmission(agentsCtx) })
    // Restart recovery: a stored Session loaded into this process may own
    // children the stopped host left mid-turn. The listener never awaits, so
    // recovery cannot delay or fail the Agent's own creation.
    ctx.inject(['agents'], (agentsCtx: Context) => {
      agentsCtx.on('agent/created', ({ agent, source }) => {
        if (source !== 'resume' || !this.config.resumeOnRestart.get()) return undefined
        this.recoverAfterRestart(agentsCtx, agent)
        return undefined
      })
    })
  }

  /** Revive host-stopped children of a resumed Agent, reporting instead of throwing. */
  private recoverAfterRestart(agentsCtx: Context, agent: Agent): void {
    const run = async (): Promise<void> => {
      const report = await this.resumeStalledChildren(agent, {
        scope: 'host-stop',
        maxAgeMs: this.config.resumeOnRestartWindowMs.get(),
        restartBudget: {
          maxAttempts: this.config.resumeOnRestartMaxAttempts.get(),
          maxElapsedMs: this.config.resumeOnRestartMaxElapsedMs.get(),
        },
      })
      for (const { id, tools } of report.unknownToolOutcomes) {
        this.ctx.logger.warn(`subagents: restart recovery left "${id}" stopped: tool call outcome unknown (${tools.join(', ')}); send the child a message to continue`)
      }
      if (report.resumed.length > 0 || report.failed.length > 0) {
        this.ctx.logger.info(`subagents: restart recovery of "${agent.id}" resumed ${report.resumed.length}, failed ${report.failed.length}`)
      }
    }
    void agentsCtx.agents.withoutInitiator(run).catch((error: unknown) => {
      // Missing session query or catalog projection means this deployment cannot recover; say so once per Agent.
      this.ctx.logger.warn(`subagents: restart recovery of "${agent.id}" skipped: ${error instanceof Error ? error.message : String(error)}`)
    })
  }

  protected async [Service.init](): Promise<void> {
    const { sessionProjections } = this.ctx
    await sessionProjections.register(subagentCatalogProjectionDefinition)
    await sessionProjections.register(subagentTimingProjectionDefinition)
    await sessionProjections.register(subagentIdentityProjectionDefinition)
    await sessionProjections.register(subagentOutcomeProjectionDefinition)
  }

  /**
   * Read process-local identity for a local managed child.
   * @param child - exact Agent object, not a Session id.
   * @returns the direct parent captured at materialization, or undefined for an unmarked Agent.
   */
  managedRouteSubject(child: Agent): Agent | undefined {
    return this.managedSubjects.parent(child)
  }

  /**
   * Resolve a delegation tool's depth policy against the current user setting.
   * @param configured - Explicit tool limit, or provider-managed for external delegation.
   * @returns The numeric limit, or undefined when the provider owns depth enforcement.
   */
  resolveMaxDepth(configured?: number | 'provider-managed'): number | undefined {
    if (configured === 'provider-managed') return undefined
    if (configured !== undefined) return configured
    const depth = this.config.maxDepth.get()
    assertSubagentMaxDepth(depth)
    return depth
  }

  /**
   * Start a local child under its reserved identity.
   * @param spec - local task, reserved child id, and result recipient.
   * @param admission - Optional synchronous, side-effect-free check for this start only; omitted adds no check.
   * @returns activation with its accepted initial message id.
   */
  startActivation(spec: SubagentActivationSpec & { readonly childId: SessionId }, admission?: (child?: Agent) => void):
  Promise<SubagentActivation & { readonly messageId: MessageId }>
  /**
   * Start a local or external child.
   * @param spec - task, backend, and result recipient.
   * @param admission - Optional synchronous, side-effect-free check for this start only; omitted adds no check.
   * @returns activation with a message id only for local children.
   */
  startActivation(spec: SubagentActivationSpec, admission?: (child?: Agent) => void): Promise<SubagentActivation>
  /**
   * Establish a managed child with backend-specific execution capabilities.
   * @param input - task, backend, and result recipient.
   * @param admission - Optional process-local synchronous, side-effect-free restriction
   * for this invocation only. Each cutoff runs registered guards once, then this
   * check, then built-in liveness, cancellation, and provider checks. Omission adds
   * no restriction. Its argument is the materialized local child when available.
   * The caller owns its lifecycle and cancellation; external handoff cannot be retracted.
   * @returns identities, execution result, and exact-activation disposal. A reserved
   * childId requires a local backend and guarantees an accepted messageId.
   */
  async startActivation(input: SubagentActivationSpec, admission?: (child?: Agent) => void): Promise<SubagentActivation> {
    const spec: SubagentActivationSpec = {
      ...input,
      request: {
        ...input.request,
        ...input.request.agentOptions === undefined ? {} : { agentOptions: { ...input.request.agentOptions } },
      },
    }
    const provider = this.expectProvider(spec.provider)
    if (spec.childId !== undefined && provider.prepareContinuable === undefined) {
      throw new SubagentError('reserved child ids require a local backend', 'UNSUPPORTED_CAPABILITY')
    }
    assertSubagentMaxDepth(spec.request.maxDepth)
    this.assertCapabilities(provider, { ...spec.request, signal: spec.signal })
    const manager = this.requireManager()
    const agents = this.ctx.get('agents')
    if (agents?.get(spec.request.parent.id) !== spec.request.parent) {
      throw new SubagentError('subagent creation requires the exact live parent agent', 'UNAUTHORIZED')
    }
    if (spec.request.outputSchema !== undefined) assertObjectJsonSchema(spec.request.outputSchema)
    const checkParent = agents.captureLiveIdentity(spec.request.parent)
    const rechecks = new Map<SubagentActivationGuard, (child?: Agent) => void>()
    const captureGuards = (): void => {
      const revision = this.activationGuardRevision
      for (const guard of [...this.activationGuards]) {
        if (!rechecks.has(guard)) rechecks.set(guard, guard(spec, provider))
      }
      if (this.activationGuardRevision !== revision) {
        throw new Error('subagent activation policy changed during evaluation')
      }
    }
    const admit = (child?: Agent): void => {
      captureGuards()
      const revision = this.activationGuardRevision
      for (const recheck of rechecks.values()) recheck(child)
      admission?.(child)
      if (this.activationGuardRevision !== revision
        || [...this.activationGuards].some(guard => !rechecks.has(guard))
        || [...rechecks.keys()].some(guard => !this.activationGuards.has(guard))) {
        throw new Error('subagent activation policy changed during evaluation')
      }
      checkParent()
      spec.signal.throwIfAborted()
      if (this.providers.get(spec.provider) !== provider) {
        throw new SubagentError(`subagent provider "${spec.provider}" changed during startup; retry the delegation`, 'UNKNOWN_PROVIDER')
      }
      if (this.ctx.get('agents')?.get(spec.request.parent.id) !== spec.request.parent) {
        throw new SubagentError('subagent creation requires the exact live parent agent', 'UNAUTHORIZED')
      }
    }
    admit()
    return provider.prepareContinuable === undefined
      ? manager.startExternal(spec, admit)
      : manager.startLocal(spec, admit)
  }

  /**
   * Register synchronous, side-effect-free admission for every startActivation caller, including workflows.
   * Each guard captures operation-local inputs and returns a recheck run once per
   * cutoff, before the invocation-local check and execution after asynchronous setup. Rejections propagate to the caller and
   * release partially created resources. Removal affects subsequent starts.
   * @param owner - plugin context owning the registration and pending checks.
   * @param guard - admission factory and its synchronous pre-start recheck.
   * @returns the registering context's effect disposer.
   */
  registerActivationGuard(owner: Context, guard: SubagentActivationGuard): () => void {
    // oxlint-disable-next-line typescript/no-misused-promises -- synchronous guard removal; Cordis also exposes an awaitable disposer.
    return owner.effect(() => {
      const owned: SubagentActivationGuard = (spec, provider) => {
        const recheck = guard(spec, provider)
        return (child) => {
          owner.fiber.assertActive()
          recheck(child)
        }
      }
      this.activationGuards.add(owned)
      this.activationGuardRevision++
      return () => {
        this.activationGuards.delete(owned)
        this.activationGuardRevision++
      }
    }, 'subagents.registerActivationGuard()')
  }

  /**
   * Register admission for parent-to-child Queue and Steer messages. Factories
   * capture before locking or asynchronous resume; checks run at inbox acceptance.
   * Removed registrations reject captured operations but not subsequent messages.
   * Denial preserves resident children and releases newly resumed children.
   * @param owner - context owning the registration and pending checks.
   * @param guard - operation-local factory returning the final synchronous check.
   * @returns the registering context's effect disposer.
   */
  registerContinuationGuard(owner: Context, guard: SubagentContinuationGuard): () => void {
    // oxlint-disable-next-line typescript/no-misused-promises -- removal is synchronous; the fiber also exposes an awaitable disposer.
    return owner.effect(() => {
      let active = true
      const owned: SubagentContinuationGuard = (parent, childId) => {
        owner.fiber.assertActive()
        if (!active) throw new Error('continuation policy was removed')
        const check = guard(parent, childId)
        return (child) => {
          owner.fiber.assertActive()
          if (!active) throw new Error('continuation policy was removed')
          return check(child)
        }
      }
      this.continuationGuards.add(owned)
      this.continuationGuardRevision++
      return () => {
        active = false
        this.continuationGuards.delete(owned)
        this.continuationGuardRevision++
      }
    }, 'subagents.registerContinuationGuard()')
  }

  /** Capture existing registrations now and enroll new registrations at final admission. */
  private captureContinuation(parent: Agent, childId: SessionId): (child: Agent) => void {
    const checks = new Map<SubagentContinuationGuard, (child: Agent) => (() => void) | void>()
    const capture = (): void => {
      const revision = this.continuationGuardRevision
      for (const guard of [...this.continuationGuards]) {
        if (!checks.has(guard)) checks.set(guard, guard(parent, childId))
      }
      if (this.continuationGuardRevision !== revision) {
        throw new Error('continuation policy changed during evaluation')
      }
    }
    capture()
    return (child) => {
      const parentSeq = parent.session.seq
      const childSeq = child.session.seq
      const selection = child.model.current()
      const selected = selection === undefined ? undefined : { ...selection }
      capture()
      const revision = this.continuationGuardRevision
      const verifiers: Array<() => void> = []
      for (const check of checks.values()) {
        const verify = check(child)
        if (verify !== undefined) verifiers.push(verify)
      }
      for (const verify of verifiers) verify()
      const current = child.model.current()
      if (this.continuationGuardRevision !== revision
        || current?.provider !== selected?.provider || current?.model !== selected?.model
        || current?.reasoningEffort !== selected?.reasoningEffort
        || [...this.continuationGuards].some(guard => !checks.has(guard))
        || [...checks.keys()].some(guard => !this.continuationGuards.has(guard))
        || parent.session.seq !== parentSeq || child.session.seq !== childSeq) {
        throw new Error('continuation policy or selection changed during evaluation')
      }
      this.ctx.fiber.assertActive()
      const agents = this.ctx.get('agents')
      if (agents?.get(parent.id) !== parent || agents.get(child.id) !== child
        || child.session.header.parentSession !== parent.id) {
        throw new SubagentError('continuation authority changed during policy evaluation', 'UNAUTHORIZED')
      }
    }
  }

  /**
   * Register an effect-owned synchronous check for child model switches.
   * @param owner - context owning the check and its disposal.
   * @param guard - check invoked after lineage validation and before selection.
   * @returns the effect disposer.
   */
  registerModelSwitchGuard(owner: Context, guard: SubagentModelSwitchGuard): () => void {
    // oxlint-disable-next-line typescript/no-misused-promises -- removal is synchronous; the fiber also exposes an awaitable disposer.
    return owner.effect(() => {
      let active = true
      const owned: SubagentModelSwitchGuard = (parent, child, selection) => {
        owner.fiber.assertActive()
        if (!active) throw new Error('model switch policy was removed')
        const check = guard(parent, child, selection)
        return () => {
          owner.fiber.assertActive()
          if (!active) throw new Error('model switch policy was removed')
          check()
        }
      }
      this.modelSwitchGuards.add(owned)
      return () => { active = false; this.modelSwitchGuards.delete(owned) }
    }, 'subagents.registerModelSwitchGuard()')
  }

  /**
   * Resume every stalled continuable descendant of an exact live Agent by
   * delivering the same `continue` a human would send. Children that are
   * running, finished, or stopped on purpose (by the user or an ancestor's
   * `interrupt_agent`) are left alone, and an overlapping or repeated call
   * never starts a child twice. A child that cannot take the message is
   * reported and does not block the rest.
   * @param root - exact live Agent whose descendants are revived.
   * @param options - `all-stalled` revives every stall; `host-stop` only what a stopped host left behind.
   * @returns resumed, skipped, and failed children.
   * @throws {@link SubagentError} when `root` is stale or discovery services are unavailable.
   */
  resumeStalledChildren(root: Agent, options: ResumeTreeOptions): Promise<SubagentResumeReport> {
    const manager = this.requireManager()
    const pass = this.resumeTail.then(() => resumeStalledDescendants(
      this.ctx,
      root,
      (parent, childId, content, source, signal) => manager.queuePrompt(parent, childId, content, source, signal),
      options,
    ))
    this.resumeTail = pass.catch(() => undefined)
    return pass
  }

  /**
   * Join progressing descendants without cancelling them. Idle descendants whose
   * inboxes require a later wake stay resident and do not delay host completion.
   * @param parent - the exact parent whose descendant work is observed.
   * @returns whether work was joined; hosts recheck parent idle after true.
   */
  async waitForChildren(parent: Agent): Promise<boolean> {
    return this.manager?.waitForChildren(parent) ?? false
  }

  /**
   * Steer one model-authored message to the sender's direct parent or direct
   * continuable child. A running target admits it at the nearest step boundary;
   * an idle target starts a turn, and an absent direct child cold-resumes from
   * persistence. The service derives durable sender attribution from the exact
   * live sender. Caller cancellation stops only pre-acceptance work.
   * @param sender - exact live Agent authorizing and originating the message.
   * @param targetId - durable direct-parent or direct-child session id.
   * @param content - model-authored content to deliver.
   * @param options - caller cancellation before inbox acceptance.
   * @returns the accepted message's inbox id.
   * @throws when continuation services are unavailable, adjacency is rejected,
   *   or the message was not admitted.
   */
  async sendMessage(
    sender: Agent,
    targetId: SessionId,
    content: ContentBlock[],
    options: SubagentSendMessageOptions,
  ): Promise<MessageId> {
    return this.requireManager().sendMessage(sender, targetId, content, options)
  }

  /**
   * Deliver one host-protocol message to a direct continuable child.
   * Symbol-keyed so host adapters can preserve their own source descriptors without
   * widening the public Service Definition or impersonating an Agent sender.
   * @param parent - exact live direct parent authorizing delivery.
   * @param childId - durable direct-child session id.
   * @param content - host-authored content to deliver.
   * @param source - durable host-protocol source descriptor.
   * @param signal - caller cancellation before inbox acceptance.
   * @param delivery - Queue as a distinct turn or Steer at the nearest step.
   * @returns the accepted message's inbox id.
   */
  private [deliverSubagentPrompt](
    parent: Agent,
    childId: SessionId,
    content: ContentBlock[],
    source: MessageSource,
    signal: AbortSignal,
    delivery: SubagentDelivery,
  ): Promise<MessageId> {
    return delivery === 'steer'
      ? this.requireManager().steerPrompt(parent, childId, content, source, signal)
      : this.requireManager().queuePrompt(parent, childId, content, source, signal)
  }

  /**
   * Interrupt one live child's current execution under a human parent
   * address or an exact live ancestor Agent. Fire-and-return: the cancel
   * signal is issued before this returns, but the target may keep running
   * until it observes the signal. Unclaimed pending inbox work, the Activation,
   * and published descendants are preserved; claimed work is not requeued.
   * Once the interrupted Agent is idle, a waking send resumes the parked FIFO
   * queue. External backends stop their single execution. An absent target
   * is an accepted no-op, as is a manager-less composition, which cannot own a
   * live Activation.
   * @param targetSessionId - the durable child session id to interrupt.
   * @param authority - the human parent address or exact live ancestor Agent.
   * @throws {SubagentError} `UNAUTHORIZED` when the authority does not own the
   *   live target.
   */
  interrupt(targetSessionId: SessionId, authority: SubagentInterruptAuthority): void {
    this.manager?.interrupt(targetSessionId, authority)
  }

  /**
   * Replace one live child's model route for its next model step. The choice is
   * recorded as the child's own `model/selection` event, so it also governs a
   * later cold resume of that child. Unlike {@link interrupt}, a missing live
   * target is an error, not a no-op; selecting a non-live child's route is not
   * supported.
   * @param targetSessionId - durable id of the live child whose route changes.
   * @param selection - complete provider, model, and optional reasoning effort.
   * @param authority - the exact live ancestor Agent.
   * @throws {SubagentError} `NOT_LIVE` when no Agent is published under the id.
   * @throws {SubagentError} `UNAUTHORIZED` when the caller is stale, targets
   *   itself, or is not a live ancestor of the target.
   */
  selectModel(targetSessionId: SessionId, selection: ModelSelection, authority: SubagentAncestorAuthority): void {
    this.beginModelSwitch(targetSessionId, selection, authority)()
  }

  /**
   * Capture live lineage and policy before asynchronous model preflight.
   * @param targetSessionId - live target child.
   * @param selection - requested complete route.
   * @param authority - exact live ancestor.
   * @returns a synchronous recheck and selection commit.
   */
  beginModelSwitch(targetSessionId: SessionId, selection: ModelSelection, authority: SubagentAncestorAuthority): () => void {
    const agents = this.ctx.get('agents')
    const caller = authority.agent
    if (agents?.get(caller.id) !== caller) {
      throw new SubagentError(
        `changing the model of "${targetSessionId}" requires the exact live ancestor agent`,
        'UNAUTHORIZED',
      )
    }
    if (caller.id === targetSessionId) {
      throw new SubagentError(`agent "${caller.id}" cannot change its own child model`, 'UNAUTHORIZED')
    }
    const target = agents.get(targetSessionId)
    if (target === undefined) {
      throw new SubagentError(
        `subagent "${targetSessionId}" is not running; a model switch applies only to a live child`,
        'NOT_LIVE',
      )
    }
    const visited = new Set<SessionId>([target.id])
    const lineage: Agent[] = [target]
    let parentId = target.session.header.parentSession
    while (parentId !== undefined && parentId !== caller.id && !visited.has(parentId)) {
      visited.add(parentId)
      const ancestor = agents.get(parentId)
      if (ancestor !== undefined) lineage.push(ancestor)
      parentId = ancestor?.session.header.parentSession
    }
    if (parentId !== caller.id) {
      throw new SubagentError(
        `subagent "${target.id}" is not a live descendant of agent "${caller.id}"`,
        'UNAUTHORIZED',
      )
    }
    const directParentId = target.session.header.parentSession
    const directParent = directParentId === undefined ? undefined : agents.get(directParentId)
    const selected = Object.freeze({ ...selection })
    const initialGuards = [...this.modelSwitchGuards]
    const checks = new Map<SubagentModelSwitchGuard, () => void>()
    const check = (): void => {
      for (const guard of [...new Set([...initialGuards, ...this.modelSwitchGuards])]) {
        if (!checks.has(guard)) checks.set(guard, guard(directParent, target, selected))
      }
      for (const verify of checks.values()) verify()
      if ([...this.modelSwitchGuards].some(guard => !checks.has(guard))) {
        throw new Error('model switch policy changed during evaluation')
      }
      this.ctx.fiber.assertActive()
      const currentAgents = this.ctx.get('agents')
      if (currentAgents?.get(caller.id) !== caller || lineage.some(agent => currentAgents.get(agent.id) !== agent)
        || (directParentId !== undefined && currentAgents.get(directParentId) !== directParent)) {
        throw new SubagentError('model switch authority changed during policy evaluation', 'UNAUTHORIZED')
      }
    }
    check()
    let consumed = false
    return () => {
      if (consumed) throw new Error('model switch admission was already consumed')
      consumed = true
      check()
      target.model.select(selected)
    }
  }

  /**
   * Close subagent admission below exact live parent Agents, stop only their
   * visible descendant Activations synchronously, then await admitted scoped
   * materializations and release those forests child-first. The scoped cutoff
   * lasts until each exact parent leaves the registry; unrelated parent trees
   * remain live.
   * @param parents - exact host-owned parent Agents entering teardown.
   * @returns once every retained descendant activation released its execution handle.
   * @throws an aggregate error after all branches settle when any failed.
   */
  async drainDescendants(parents: readonly Agent[]): Promise<void> {
    const manager = this.manager
    // An absent activation manager cannot own materialized children.
    if (manager === undefined) return
    await manager.drainDescendants(parents)
  }

  /**
   * Release selected resident direct children of one exact live
   * parent. Other children of the same parent remain admitted and resident.
   * Absent targets and a manager-less composition are accepted no-ops.
   * @param parent - exact live direct parent authorizing the selected release.
   * @param childIds - durable direct-child ids to release when resident.
   * @returns once every selected activation released its execution handle.
   * @throws {SubagentError} `UNAUTHORIZED` when a resident target belongs to a
   *   different parent or the supplied parent identity is stale.
   */
  async drainChildren(parent: Agent, childIds: readonly SessionId[]): Promise<void> {
    const manager = this.manager
    if (manager === undefined) return
    await manager.drainChildren(parent, childIds)
  }

  /**
   * Read the parent's durable direct-child catalog without loading or resuming an Agent.
   * The service owns and releases the live-preferred Session observation.
   * @param parentSessionId - parent whose direct children are requested.
   * @param signal - cancellation forwarded to the Session query.
   * @returns catalog children in parent event order.
   * @throws {@link SubagentError} when query or catalog projection is unavailable.
   * @throws SessionQueryError when the parent cannot be read or the query is cancelled.
   */
  listChildren(parentSessionId: SessionId, signal?: AbortSignal): Promise<SubagentCatalogEntry[]> {
    return listSubagentChildren(this.ctx, parentSessionId, signal)
  }

  /**
   * Recursively list reachable parent catalogs in stable pre-order, preserving
   * each catalog's event order. Each row carries its catalog parent and depth;
   * external children are leaves; one-shot and unknown-mode children remain
   * traversal nodes. Unknown modes
   * produce unsupported diagnostics. Unreadable child catalogs produce corrupt
   * or unavailable diagnostics and stop only that branch. Root read failures,
   * missing services or projections, and cancellation reject the whole listing.
   * Each catalog is observed once and released before the next read. No Agent
   * is loaded or resumed; Sessions absent from reachable catalogs are omitted.
   * @param rootSessionId - session whose catalog starts descendant discovery.
   * @param signal - cancellation forwarded to and checked around each catalog read.
   * @returns children and branch diagnostics in parent-catalog pre-order.
   * @throws {@link SubagentError} when listing dependencies are unavailable or the caller cancels.
   * @throws SessionQueryError when the root catalog cannot be read.
   */
  listDescendants(rootSessionId: SessionId, signal?: AbortSignal): Promise<SubagentDescendantListEntry[]> {
    return listSubagentDescendants(this.ctx, rootSessionId, signal)
  }

  /**
   * Deliver one browser-authored message to a continuable child through the
   * exact live direct parent, retaining the caller-minted request identity and
   * validated browser zone on the accepted message. Success identifies the
   * message the child's inbox accepted; later execution is independent of this
   * call. Queue delivery targets a later turn; steer delivery targets the
   * nearest step and retains the Agent loop's best-effort fallback semantics.
   * Image parts are admitted and persisted through the attachment store
   * before delivery, and the child's model must accept image input.
   * Cold resume at capacity rejects with `subagent/delivery-unavailable`.
   * @param request - durable address, delivery, minted identity, content, and optional browser zone.
   * @param signal - carrier cancellation, owning the call until inbox acceptance.
   * @returns the accepted message's inbox identity.
   * @throws {RemoteError} `gateway/bad-request`, `subagent/attachment-invalid`,
   *   `subagent/invalid-time-zone`, `subagent/parent-unavailable`,
   *   `subagent/not-resumable`, `subagent/unauthorized`,
   *   `subagent/delivery-unavailable`, `gateway/cancelled`, or `gateway/internal`.
   */
  @Remote('prompt')
  async prompt(request: SubagentPromptRequest, signal: AbortSignal): Promise<SubagentPromptReceipt> {
    const { parentSessionId, childSessionId, clientTimeZone, delivery } = request
    validateControlRequest('subagent.prompt', request)
    const canonicalTimeZone = clientTimeZone === undefined
      ? undefined
      : canonicalClientTimeZone(clientTimeZone)
    if (clientTimeZone !== undefined && canonicalTimeZone === undefined) {
      throw new RemoteError(
        'subagent/invalid-time-zone',
        'clientTimeZone must be UTC or a valid IANA Area/Location name',
        { value: clientTimeZone },
      )
    }
    const parent = this.ctx.get('agents')?.get(parentSessionId)
    if (parent === undefined) {
      throw new RemoteError(
        'subagent/parent-unavailable',
        `parent session "${parentSessionId}" is not live`,
        { parentSessionId },
      )
    }
    const principal = principalOf(this.ctx.invocation)
    const source: BrowserPromptSource = {
      kind: 'user',
      rpcId: request.requestId,
      ...(canonicalTimeZone === undefined ? {} : { clientTimeZone: canonicalTimeZone }),
      ...(principal === undefined ? {} : { principal }),
    }
    try {
      // Admission precedes delivery: image parts become durable references
      // here, so the child inbox only ever accepts Host-persisted attachments.
      let content: ContentBlock[]
      if (request.content.every((part): part is { readonly type: 'text'; readonly text: string } => part.type === 'text')) {
        content = request.content.map(part => ({ type: 'text', text: part.text }))
      } else {
        const attachments = this.ctx.get('attachments')
        if (attachments === undefined) throw new Error('subagent image prompt requires an attachment store')
        content = await attachments.admitPromptContent(request.content)
      }
      return {
        messageId: await this[deliverSubagentPrompt](
          parent,
          childSessionId,
          content,
          source,
          signal,
          delivery,
        ),
      }
    } catch (error: unknown) {
      return rejectPrompt(error, childSessionId, signal)
    }
  }

  /**
   * Remote face of {@link interrupt} under one durable parent address. No
   * catalog, history, persistence, or parent Agent lookup runs: the core
   * primitive alone authorizes the address against the live Activation, which
   * is what keeps a live child interruptible while its parent Agent is offline.
   * Absent, idle, and already-completed targets are accepted no-ops there.
   * @param childSessionId - durable child session id to interrupt.
   * @param parentSessionId - durable direct parent whose authority is claimed.
   * @param mode - required continuable-address discriminator.
   * @returns acknowledgement that the cancel signal was admitted, not that the target is quiescent.
   * @throws {RemoteError} `gateway/bad-request` for an empty id,
   *   `subagent/unauthorized` when the address does not own the live target,
   *   otherwise `gateway/internal`.
   */
  @Remote('interruptByParent')
  interruptByParent(
    childSessionId: SessionId,
    parentSessionId: SessionId,
    mode: 'continuable',
  ): SubagentInterruptReceipt {
    validateControlRequest('subagent.interrupt', { childSessionId, parentSessionId, mode })
    try {
      this.interrupt(childSessionId, { kind: 'user', parentSessionId })
    } catch (error: unknown) {
      if (error instanceof SubagentError && error.code === 'UNAUTHORIZED') {
        throw new RemoteError(
          'subagent/unauthorized',
          'subagent does not belong to this parent',
          { childSessionId },
          { cause: error },
        )
      }
      throw new RemoteError('gateway/internal', 'subagent interrupt failed', {}, { cause: error })
    }
    return { accepted: true }
  }

  /**
   * Remote face of {@link resumeStalledChildren}: the one control a human
   * presses to revive every stalled continuable descendant of a live session,
   * instead of sending `continue` to each child. It delivers exactly what that
   * message would, leaves running, finished, and deliberately stopped children
   * alone, and is safe to call repeatedly: an overlapping call sees the first
   * call's effects and starts nothing twice.
   * @param sessionId - live session whose descendants are revived.
   * @returns the resumed, skipped, and failed children.
   * @throws {RemoteError} `gateway/bad-request` for an empty id,
   *   `subagent/parent-unavailable` when no live Agent carries the session,
   *   `subagent/unauthorized` when the live Agent is stale, otherwise `gateway/internal`.
   */
  @Remote('resumeStalled')
  async resumeStalled(sessionId: SessionId): Promise<SubagentResumeStalledReceipt> {
    validateControlRequest('subagent.resumeStalled', { sessionId })
    const root = this.ctx.get('agents')?.get(sessionId)
    if (root === undefined) {
      throw new RemoteError(
        'subagent/parent-unavailable',
        `session "${sessionId}" is not live`,
        { parentSessionId: sessionId },
      )
    }
    try {
      const { resumed, skipped, failed } = await this.resumeStalledChildren(root, { scope: 'all-stalled' })
      return { resumed, skipped, failed }
    } catch (error: unknown) {
      if (error instanceof SubagentError && error.code === 'UNAUTHORIZED') {
        throw new RemoteError(
          'subagent/unauthorized',
          'session is no longer the live Agent',
          { childSessionId: sessionId },
          { cause: error },
        )
      }
      throw new RemoteError('gateway/internal', 'resuming stalled subagents failed', {}, { cause: error })
    }
  }

  /**
   * Remote face of durable catalog dismissal: append one `subagent/catalog/dismiss`
   * event to the parent Session so every catalog reader — the web picker and
   * `list_agents` alike — stops listing the child. The child's own Session,
   * its history, and continuation delivery stay untouched. The parent need not
   * be live: a cold write handle appends through session persistence.
   * Serialized per parent; an already-dismissed child resolves without writing.
   * @param request - durable parent/child address.
   * @returns the dismissal acknowledgement after durability.
   * @throws {RemoteError} `gateway/bad-request` for an empty id,
   *   `subagent/unauthorized` when the parent does not own the child,
   *   otherwise `gateway/internal`.
   */
  @Remote('dismissCatalogChild')
  dismissCatalogChild(request: SubagentCatalogDismissRequest): Promise<SubagentCatalogDismissReceipt> {
    validateControlRequest('subagent.dismiss', request)
    return this.enqueueDismissal(request.parentSessionId, () =>
      runCatalogDismissal(this.ctx, request))
  }

  /** Serialize dismissal writes per parent Session; completed tails drop out. */
  private enqueueDismissal<T>(parentSessionId: SessionId, operation: () => Promise<T>): Promise<T> {
    const previous = this.dismissTails.get(parentSessionId) ?? Promise.resolve()
    const result = previous.then(operation)
    const tail = result.then(() => undefined, () => undefined)
    this.dismissTails.set(parentSessionId, tail)
    return result.finally(() => {
      if (this.dismissTails.get(parentSessionId) === tail) this.dismissTails.delete(parentSessionId)
    })
  }

  /**
   * Register a provider under its name. Registration is effect-scoped and HMR
   * safe; removing a provider blocks new starts but does not revoke runs that
   * were already returned to their holders. Providers without either execution
   * method are rejected with UNSUPPORTED_CAPABILITY before registration.
   * @param provider - the trusted provider implementation.
   * @returns the exact Cordis effect disposer.
   */
  registerProvider(provider: SubagentProvider): () => void {
    const name = provider.name
    if (provider.start === undefined && provider.prepareContinuable === undefined) {
      throw new SubagentError(`subagent provider "${name}" must implement start or prepareContinuable`, 'UNSUPPORTED_CAPABILITY')
    }
    // oxlint-disable-next-line typescript/no-misused-promises -- synchronous disposer
    return this.ctx.effect(function* (this: SubagentRuntime) {
      if (this.providers.has(name)) {
        throw new SubagentError(`a subagent provider named "${name}" is already registered`, 'DUPLICATE_PROVIDER')
      }
      this.providers.set(name, provider)
      yield () => {
        this.providers.delete(name)
        this.emitLifecycle('subagent/provider-removed', name)
      }
      // A throwing added-listener unwinds the yielded rollback, matching the
      // repository's fail-loud registration semantics.
      this.ctx.emit('subagent/provider-added', provider)
    }.bind(this), 'subagents.registerProvider()')
  }

  /**
   * Look up a provider by name.
   * @param name - the provider name.
   * @returns the provider, or undefined when absent.
   */
  getProvider(name: string): SubagentProvider | undefined {
    return this.providers.get(name)
  }

  /**
   * List registered provider names in insertion order.
   * @returns the registered names.
   */
  list(): string[] {
    return [...this.providers.keys()]
  }

  /**
   * Resolve one provider's detached continuable-creation contribution. Method
   * presence on the provider IS the capability, so a provider without it is
   * rejected before the manager reserves any child resources.
   */
  private async prepareContinuable(
    name: string,
    request: ContinuableCreateRequest,
  ): Promise<ContinuableCreateSpec> {
    const provider = this.expectProvider(name) as SubagentProvider & Required<Pick<SubagentProvider, 'prepareContinuable'>>
    return provider.prepareContinuable(request)
  }

  /** Look up a provider for dispatch or fail loud. */
  private expectProvider(name: string): SubagentProvider {
    const provider = this.providers.get(name)
    if (provider === undefined) {
      throw new SubagentError(`no subagent provider registered for "${name}"`, 'NO_PROVIDER')
    }
    return provider
  }

  /** Resolve the subagent manager or fail loud. */
  private requireManager(): SubagentManager {
    if (this.manager === undefined) {
      throw new SubagentError(
        'continuable subagents require the agents service',
        'CONTINUATION_UNAVAILABLE',
      )
    }
    return this.manager
  }

  /**
   * Build the lifecycle observer for one continuable Activation's residency
   * epoch, so the manager publishes its edges without owning event dispatch.
   */
  private observeActivation(
    provider: string,
    childId: SessionId,
    parent: Agent,
  ): ActivationObserver {
    return createActivationObserver(this.emitLifecycle, provider, childId, parent)
  }

  /** Reject the first requested capability that the provider lacks. */
  private assertCapabilities(provider: SubagentProvider, request: SubagentStartRequest): void {
    if (request.agentPreset !== undefined && (!provider.capabilities.agentPreset || provider.inheritsParentContext)) {
      throw new SubagentError(
        `subagent provider "${provider.name}" does not support independent agent preset selection`,
        'UNSUPPORTED_CAPABILITY',
      )
    }
    const needs: { when: boolean; cap: keyof SubagentCapabilities }[] = [
      { when: request.agentOptions !== undefined, cap: 'agentOptions' },
      { when: request.outputSchema !== undefined, cap: 'outputSchema' },
      { when: request.maxDepth !== undefined, cap: 'depthLimit' },
    ]
    for (const { when, cap } of needs) {
      if (when && !provider.capabilities[cap]) {
        throw new SubagentError(
          `subagent provider "${provider.name}" does not support the "${cap}" capability`,
          'UNSUPPORTED_CAPABILITY',
        )
      }
    }
  }

}

export default SubagentRuntime
