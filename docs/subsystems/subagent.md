# Subagents

English

The unified activation API manages local conversations and external executions.

## Capabilities and activation requests

Every backend uses startActivation. Capability flags validate request options; prepareContinuable selects local Agent creation, while start selects one external execution. The model-facing tool uses parent delivery. Workflow and code mode consumers can await caller results without injecting another parent message. Historical children with unavailable descriptors remain discoverable as `mode: 'unknown'` without granting continuation capabilities; the [package README](../../packages/subagent/subagent/README.md) defines catalog persistence.

Optional `request.cwd` selects the child's initial directory; relative paths resolve against the parent's current effective directory. Omitting it captures that directory at admission. Local child Sessions retain the parent's original project, and cold resume retains their logged directory state.

```ts type-equiv
/**
 * Start-time options supported by a registered backend. The manager checks
 * every requested option before preparing a local child or starting an external
 * execution. depthLimit controls maxDepth; the remaining flag names match
 * SubagentStartRequest fields.
 */
interface SubagentCapabilities {
  readonly agentOptions: boolean
  /** Supports selecting a preset independently of the parent's composition. */
  readonly agentPreset: boolean
  readonly outputSchema: boolean
  readonly depthLimit: boolean
}
```

```ts type-equiv
/** One managed child execution and its result delivery policy. */
interface SubagentActivationSpec {
  /** Registered backend to use. */
  readonly provider: string
  /** Short task label retained in cataloged child membership. */
  readonly label: string
  /** Optional reserved identity for a local child; external backends allocate their own ids. */
  readonly childId?: SessionId
  /** Task, parent, and backend-supported execution options. */
  readonly request: Omit<SubagentStartRequest, 'label' | 'signal'>
  /** Cancellation before publication; callers own later cancellation through dispose. */
  readonly signal: AbortSignal
  /** Parent delivery notifies the model; caller delivery only returns the result. Local children always enter the parent catalog. */
  readonly delivery: 'parent' | 'caller'
}
```

```ts type-equiv
/**
 * Capture admission inputs for one start and return a synchronous pre-start check.
 * The runtime calls the check immediately and after asynchronous setup; throwing
 * rejects admission. Captured checks remain responsible for pending starts when
 * their registration is removed.
 * @param spec - borrowed start inputs shared by every caller.
 * @param provider - backend selected for this start.
 * @returns a synchronous admission recheck; its optional Agent is the materialized local child.
 */
type SubagentActivationGuard = (spec: SubagentActivationSpec, provider: SubagentProvider) => (child?: Agent) => void
```

```ts type-equiv
/**
 * Capture a model switch policy check after lineage authorization. The returned
 * check runs immediately and before recording, including after asynchronous preflight.
 * @param parent - exact live direct parent, or undefined when unavailable.
 * @param child - exact live target Agent.
 * @param selection - requested provider, model, and optional effort.
 * @returns a synchronous policy recheck.
 */
type SubagentModelSwitchGuard = (parent: Agent | undefined, child: Agent, selection: Readonly<ModelSelection>) => () => void
```

```ts type-equiv
/**
 * Capture one parent-to-child message admission before locking or asynchronous resume.
 * The returned check runs immediately before inbox acceptance against the current
 * local child. Factories only capture policy and must not mutate runtime state;
 * child lineage is not yet known during cold capture. Checks must not mutate
 * selection, policy, or registrations. A check may return a pure final verifier,
 * run after all checks to confirm its authorization remains current. This does
 * not govern later requests or residency.
 * @param parent - exact live direct parent authorizing the message.
 * @param childId - durable child session addressed by this operation.
 * @returns synchronous admission check and optional final verifier; throwing rejects input.
 */
type SubagentContinuationGuard = (parent: Agent, childId: SessionId) => (child: Agent) => (() => void) | void
```

```ts type-equiv
/** A managed execution; disposal addresses this exact activation, never a later resume. */
interface SubagentActivation {
  /** Stable identity of the child. */
  readonly childId: SessionId
  /** Accepted inbox message, when the backend has a local inbox. */
  readonly messageId?: MessageId
  /**
   * Execution result after teardown settles and notifications are sent; capture failures reject.
   * Teardown failures are reported by dispose() without replacing a captured result.
   */
  readonly result: Promise<SubagentResult>
  /** Stop and release this activation and its owned descendants; rejects on teardown failure. */
  dispose(): Promise<void>
}
```

```ts type-equiv
/**
 * Task and optional capabilities supplied to a backend. startActivation carries
 * these fields in request while owning its label, cancellation, and delivery
 * policy separately.
 */
interface SubagentStartRequest {
  /** Initial child directory; relative paths resolve against the parent's current directory. Omitted inherits that directory at start. */
  readonly cwd?: string
  /**
   * Independent preset id; omission joins the parent's current generation.
   * Requires a provider with `capabilities.agentPreset` that does not inherit
   * parent context.
   */
  readonly agentPreset?: string
  /** Optional short display label persisted with a session-backed child. */
  readonly label?: string
  /** Content delivered as the child's user message. */
  readonly prompt: ContentBlock[]
  /**
   * The spawning agent. Its effective directory supplies the default cwd;
   * in-process children retain its origin, lineage, and delegation depth.
   */
  readonly parent: Agent
  /**
   * Cancellation signal from the spawning context (the tool's `exec.signal`).
   * This is the canonical cancellation channel both before and after startup:
   * a provider rejects `start()` after cleaning partial resources when it
   * fires before the run is published, and cancels the published run's
   * remaining turn work when it fires afterward.
   */
  readonly signal: AbortSignal
  /**
   * Optional host-Agent provider, model, reasoning-effort, and output-token
   * overrides. Requires {@link SubagentCapabilities.agentOptions}; in-process
   * providers merge them over the parent Agent's options when they create the
   * child, while the DSH SDK provider merges them over its instance defaults
   * before initializing the separate child runtime.
   */
  readonly agentOptions?: AgentOptions
  /**
   * Object-rooted JSON Schema within `assertObjectJsonSchema`'s enforced subset. Start rejects
   * unsupported schemas or providers without the capability. Data must be plain host-realm JSON;
   * a successful child returns the matching value as {@link SubagentResult.structured}.
   */
  readonly outputSchema?: ObjectJsonSchema
  /**
   * Optional absolute delegation-depth cap for the child being started: its
   * computed depth must be less than or equal to this non-negative safe
   * integer. Requires {@link SubagentCapabilities.depthLimit}; rejected at
   * start otherwise.
   */
  readonly maxDepth?: number
}
```

```ts type-equiv
/** Provider-facing request with an absolute directory selected before startup. */
interface ResolvedSubagentStartRequest extends SubagentStartRequest {
  /** Absolute child directory captured from the parent or explicit request. */
  readonly cwd: string
}
```

## Local children and activations

`ApprovedRouteCapture` carries one reconciled Settings decision for exact candidate probes; its owner checks Settings and Agent liveness. It does not establish adapter readiness or authorize later dispatch.

Source: [`packages/subagent/tool-subagent/src/approved-route-capture.ts`](../../packages/subagent/tool-subagent/src/approved-route-capture.ts)

```ts type-equiv
/** A captured approved list and the synchronous admission required before and after each probe. */
interface ApprovedRouteCapture {
  readonly routes: readonly Readonly<AllowedModelRoute>[]
  /** Reject stale authority or a route outside the captured approved list. */
  check(route: Readonly<AllowedModelRoute>): void
}
```

Spawn alone supports an independent `agentPreset`; omission and fork inherit the parent's active composition. The [child preset rules](../../packages/subagent/subagent/README.md#restoring-child-composition) define explicit selection, event ordering, and historical restoration.

A local child has a durable Session and at most one live activation. The manager reserves identity and capacity, prepares the child through its backend, and owns input admission, cold resume, and child-first disposal. The activation result settles after resource release and completion notification. Disposal reports cleanup failure separately without replacing a captured result. Structured capture closes input for that activation; a later cold resume does not inherit the output schema.

`SubagentRuntime.selectModel(targetSessionId, selection, authority)` replaces one live child's model route under an exact live ancestor Agent. The service installs the child's Agent-scoped model selection, so a step already failing on its route retries the replacement on the next attempt and every later request keeps it until the Agent is disposed; the override is process-local, so a cold resume composes the descriptor's creation route again. Unlike interrupt, a missing live target rejects with `NOT_LIVE` rather than accepting a no-op, and self-targeting or stale ancestor objects reject with `UNAUTHORIZED`.

```ts type-equiv
/**
 * What the continuation manager asks a provider for while materializing one
 * continuable child's FIRST activation. The manager has already reserved the
 * durable child identity and owns every later operation, so this request
 * carries only what distinguishes a fresh child from one seeded with parent
 * history.
 */
interface ContinuableCreateRequest {
  /** Absolute initial directory captured before provider preparation. */
  readonly cwd: string
  /** The reserved durable child session id, for provider diagnostics. */
  readonly sessionId: SessionId
  /** The delegating parent agent whose history a seeding provider reads. */
  readonly parent: Agent
  /**
   * Caller cancellation, which owns preparation only until the manager accepts
   * the initial prompt into the child's inbox.
   */
  readonly signal: AbortSignal
}
```

```ts type-equiv
/**
 * A provider's detached contribution to one continuable child's creation. This
 * is DATA, never a capability: it carries no Agent, `AgentHandle`, prompt
 * delivery, result, disposal, or resume operation, because the continuation
 * manager owns the child's whole lifecycle after preparation.
 */
interface ContinuableCreateSpec {
  /**
   * Completed-turn prefix of the parent's log to seed the child session with,
   * or absent for a fresh child. Same durable contract as
   * `CreateAgentOptions.seed`: contiguous from seq 0, lossless JSON, balanced.
   */
  readonly seed?: readonly SessionEvent[]
}
```

## Messages and interruption

sendMessage authorizes the exact live sender and permits only adjacent local agents. Running children receive steering input; absent continuable children resume from persistence. External executions reject follow-ups. Both local and external executions automatically report their final text, structured result, diagnostic, and status in the parent settlement notice. Local children can also send messages through send_message. caller delivery suppresses settlement notices. drainDescendants and drainChildren await owned work teardown for local and external activations.

```ts type-equiv
/** Durable attribution for one model-authored message between Agents. */
interface AgentMessageSource {
  readonly kind: 'agent-message'
  /** A message another agent addressed to this one (`relay` context form). */
  readonly form: 'relay'
  /** Session id of the Agent whose tool call produced the message. */
  readonly senderSessionId: SessionId
}
```

```ts type-equiv
/**
 * Durable attribution for the runtime's own account of a continuable child
 * settling. Deliberately a different kind from
 * {@link AgentMessageSource}: an Agent message is content the sender chose,
 * while this message is the manager stating what became of the child, and a
 * transcript that merged them would credit the child with words it never wrote.
 */
interface SubagentSettledMessageSource {
  readonly kind: 'subagent-settled'
  /** A runtime account shown without expanding the row (`notice` context form). */
  readonly form: 'notice'
  /** One-line account of how the child ended. */
  readonly summary: string
  /** Session id of the child that settled. */
  readonly senderSessionId: SessionId
}
```

```ts type-equiv
/** Options for one model-authored message between adjacent Agents. */
interface SubagentSendMessageOptions {
  /** Caller cancellation, owning the operation only until inbox acceptance. */
  readonly signal: AbortSignal
}
```

```ts type-equiv
/**
 * Authority under which one interrupt request is admitted. `user` carries the
 * durable direct-parent address a human client presented; `ancestor` carries
 * the exact live Agent object whose recorded lineage must contain the caller.
 */
type SubagentInterruptAuthority =
  | { readonly kind: 'user'; readonly parentSessionId: SessionId }
  | { readonly kind: 'ancestor'; readonly agent: Agent }
```

## Durable enumeration

`listChildren` reads the parent-owned catalog of all local children and parent-delivery external children. Caller-delivery external executions leave membership and result collection to their caller; local workflow children remain discoverable after completion. External entries carry `mode: 'external'` and cannot open a child Session or accept follow-ups. Catalog entries record membership at creation without execution status. `list_agents` exposes direct continuable children with `running` or `inactive` activity; see the [control tool](../../packages/subagent/tool-subagent-control/README.md#list_agents).

## Results and backend handles

SubagentResult is available to program consumers. The activation registry retains the external backend handle until disposal completes. A cleanup failure does not replace a captured execution result: the activation result and parent notice retain it, while dispose rejects and the live subagent/end event reports error. Backend-owned diagnostics must satisfy the safe-detail requirements below.

```ts type-equiv
/**
 * The terminal outcome of a subagent run, resolved by {@link SubagentRun.result}.
 */
interface SubagentResult {
  /**
   * The child's final assistant output is the content of its last non-empty
   * assistant message. Empty-content messages, including usage-only messages,
   * are skipped. Without a non-empty message, the output is its accumulated
   * assistant text stream, or `[]` when the child produced neither.
   */
  readonly output: readonly ContentBlock[]
  /**
   * The structured result after a requested `outputSchema` was successfully
   * satisfied. Requesting a schema does not guarantee presence: a provider can
   * end with `stopReason: 'error'` when the child fails or finishes without a
   * valid capture. The structured value is validated against the requested
   * output schema by the provider; `unknown` here because the seam is
   * schema-agnostic.
   */
  readonly structured?: unknown
  /**
   * Provider-authored, non-assistant failure detail for a non-`completed`
   * result. Providers keep this text free of tool inputs, file contents,
   * environment values, credentials, and raw protocol payloads, and limit it
   * to 4096 UTF-8 bytes. Consumers present it separately from {@link output}.
   */
  readonly diagnostic?: string
  /** Why the run ended. A non-`completed` reason means `output` may be partial. */
  readonly stopReason: SubagentStopReason
}
```

```ts type-equiv
/**
 * Why a subagent run ended. Merge-extensible (a backend may add variants);
 * consumers branch on the known cases and fall through `default`. The known
 * cases mirror the harness turn-end vocabulary so the tool layer can map a
 * non-`completed` result to an `isError` tool result.
 */
interface SubagentStopReasonMap {
  /** The child finished its turn normally. */
  completed: 'completed'
  /** Cancelled through the request signal or disposal. */
  aborted: 'aborted'
  /** Model or transport failure. */
  error: 'error'
  /** The child hit its token ceiling before finishing. */
  'max-tokens': 'max-tokens'
  /** The child declined the task. */
  refusal: 'refusal'
}
```

```ts type-equiv
/**
 * Backend execution handle owned directly by the activation registry.
 * A result may become available before resource release; the manager always
 * disposes the handle and awaits cleanup. Backend startup failures clean up
 * partial resources before rejecting, while accepted execution failures settle
 * through result.
 */
interface SubagentRun {
  /** Provider-minted id, unique across all parents, providers, and local Sessions in this runtime. */
  readonly id: SessionId
  /**
   * Resolves with the child's terminal {@link SubagentResult} when the run
   * settles. Does NOT reject on a child-level failure — a model/transport
   * failure resolves with `stopReason: 'error'` so the consumer maps it to an
   * `isError` tool result. Rejects on an infrastructure fault the seam cannot
   * represent as a stop reason.
   */
  readonly result: Promise<SubagentResult>
  /**
   * Cancel remaining work, reach child quiescence, and release resources.
   * Idempotent.
   */
  dispose(): Promise<void>
}
```

## The provider contract: SubagentProvider

`SubagentManager` owns startup, message admission, and execution lifetimes. Spawn and Fork contribute detached creation inputs for local Agents. Codex, Claude Code, ACP, and DSH SDK contribute one execution handle; they do not gain multiple turns. Each activation is an execution record that directly retains its AgentHandle or SubagentRun. External completion follows the handle’s result promise; inbox and idle admission belong only to local execution. Both paths share admission, capacity, parent ownership, cancellation, and disposal. The [package reference](../../packages/subagent/subagent/README.md) describes composition and deployment requirements.

```ts type-equiv
/**
 * One registered transport for running child agents. Providers are trusted
 * same-process implementations; callers treat descriptors and returned values
 * as borrowed immutable data. The service may call one provider concurrently
 * for distinct children. Providers isolate operation-local mutable state; a
 * shared capacity controller may delay an operation but must not couple its
 * settlement or cleanup to a sibling.
 */
interface SubagentProvider {
  /** Unique registry name (e.g. `spawn`, `fork`, `acp`). */
  readonly name: string
  /** The start-time features this provider supports (see {@link SubagentCapabilities}). */
  readonly capabilities: SubagentCapabilities
  /**
   * Whether the child sees the parent's completed-turn prefix. This is descriptive, not a
   * service-validated start capability: the model-facing tool derives truthful wording from it.
   * It says nothing about tool registration, injected services, or authority inheritance.
   */
  readonly inheritsParentContext: boolean
  /**
   * Optional static provider-owned provider/model route for child Agent
   * options. Consumers merge tool/model overrides over these values before
   * preflight; providers whose route derives from the parent omit it. The value
   * is detached immutable data and requires `agentOptions` support.
   */
  readonly agentRouteDefaults?: Readonly<{ provider: string; model: string }>
  /**
   * Establish one external execution and return its owned handle.
   * The service has already validated that every requested start-time
   * capability is supported. Before fulfillment, the provider owns setup and
   * cleans any unpublished partial resources before rejecting. Ownership transfers on
   * fulfillment; subsequent turn or infrastructure failure settles through
   * the returned run. Distinct starts may overlap; cancellation, failure,
   * result settlement, and disposal remain independent for each run.
   */
  start?(request: ResolvedSubagentStartRequest): Promise<SubagentRun>
  /**
   * OPTIONAL (continuable-creation capability): contribute the detached
   * creation inputs that distinguish this provider's continuable children —
   * only whether the child session is seeded with parent history. Method
   * presence selects local activation execution. Providers without it execute
   * through start and do not accept subsequent messages.
   *
   * This is the provider's ONLY participation in a continuable child. The
   * continuation manager owns identity reservation, composition, Agent
   * creation, prompt delivery, cold resume, ownership, and disposal, so a
   * provider never sees the child's Agent, handle, turns, or teardown.
   * Distinct preparations may overlap; each follows its own signal and returns
   * data belonging only to `request.sessionId`.
   */
  prepareContinuable?(request: ContinuableCreateRequest): Promise<ContinuableCreateSpec>
}
```

## Durable enumeration: `listChildren()`, `listDescendants()`, and their entries

The model-facing `list_agents` adapter reports current activity as `running` or `inactive`. These values do not describe task completion or guarantee that `send_message` will succeed.

`SubagentRuntime.listChildren(parentSessionId, signal?)` reads the parent's `subagentCatalog` view through a live-preferred Session observation and releases that observation on success or failure. It returns direct-child entries in parent event order without reading child logs or enumerating the Session corpus. Query failures propagate; a missing catalog projection fails explicitly. Browser rows derive membership from the shared projection store and add activity from Session status; the control stream pushes complete catalog updates. `listDescendants()` recursively reads those catalogs and derives `hasChildren` from each child catalog. [The parent-catalog Agent Note](../../.agents/notes/implemented/architecture/2026-09-01-parent-owned-subagent-catalog.md) owns creation, fork isolation, ordering, and persistence costs.

`SubagentRuntime.listDescendants(rootSessionId)` recursively calls the same catalog reader in stable pre-order, preserving each parent's event order. External entries are leaves without local Sessions. One-shot and unknown-mode entries remain traversal nodes; unknown modes produce `unsupported` diagnostics. An unreadable child catalog produces `corrupt` or `unavailable` and stops only that branch. Root read failures, missing services or projections, and cancellation reject the listing. Each reachable catalog is observed once and released before the next read; repeated ids and cycles are skipped. Sessions absent from reachable catalogs are not discovered, including ordinary Session forks and any subagents below those forks. Each row carries its catalog parent and root-relative depth:

```ts type-equiv
/** One catalog descendant with its direct parent and edge distance from the requested root. */
type SubagentDescendantListEntry = (
  | (Extract<SubagentListEntry, { readonly kind: 'child' }> & SubagentChildFacts)
  | Exclude<SubagentListEntry, { readonly kind: 'child' }>
) & {
  /** Parent whose catalog contains this child. */
  readonly parentId: SessionId
  /** Edge distance from the requested root; direct children are `1`. */
  readonly depth: number
}
```



<!-- BEGIN GENERATED cordis-surface (gen-cordis-catalog.ts) — do not edit between markers -->

<a id="cordis-surface"></a>

## Cordis API

Generated from source by `scripts/gen-cordis-catalog.ts` (verified fresh by `pnpm run verify-cordis-catalog` in doc-sync; regenerate with `pnpm run gen-cordis-catalog`) — the language sides differ only in locale-specific paired document paths. Signature blocks use a `ts cordis-catalog` fence and keep the original source JSDoc; dispatch modes are defined in the [primer](../cordis-primer.md#dispatch-modes), and the framework-inherited `ctx` API lives in [cordis-api/inherited.md](../cordis-api/inherited.md).

<a id="ctxmodel-intel--modelintelservice"></a>

### `ctx.model-intel` — `ModelIntelService`

Cached model-intelligence datasheet and approved-route resolver.

```ts cordis-catalog
/**
 * Re-read measured calibration records. A failed or invalid read leaves the
 * prior snapshot unchanged; expiry is enforced on every read.
 * @returns the number of fresh records now available.
 */
async refreshMeasured(): Promise<number>

/**
 * Read the fresh measured record for one exact route and effort.
 * @param provider - exact provider id.
 * @param model - exact model id.
 * @param effort - reasoning effort id, or empty for the default.
 * @returns the record, or undefined when no fresh measurement exists.
 */
measuredRecord(provider: string, model: string, effort: string = ''): CalibrationRecord | undefined

/**
 * Replace the in-memory measured snapshot. Test and calibration seam.
 * @param records - complete fresh record set.
 */
injectMeasured(records: readonly CalibrationRecord[]): void

/**
 * Merge fresh research-only routes after the manual datasheet. A manual route
 * wins in full. The shared date is conservative across all included entries.
 * @returns the current merged advisory snapshot.
 */
getDatasheet(): ModelIntelDatasheet

/**
 * Count supplied research routes overridden by the loaded manual datasheet.
 * @param routes - exact provider/model pairs in the research result.
 * @returns the number of supplied routes whose manual entry takes precedence.
 */
countManualOverrides(routes: readonly { provider: string; model: string }[]): number

/**
 * Read the configured validation bounds for a research sidecar.
 * @returns detached byte, source, entry and source-age limits.
 */
researchReadLimits(): { maxBytes: number; maxSources: number; maxEntries: number; maxSourceAgeHours: number }

/**
 * Replace the in-memory datasheet wholesale. Test and invariant seam: the
 * caller supplies a complete replacement for the current process.
 * @param datasheet - the snapshot to install as the current datasheet.
 */
injectDatasheet(datasheet: ModelIntelDatasheet): void

/**
 * Resolve the `auto` child-model route for one delegation task: the best
 * datasheet entry among registered providers not marked `authConfigured: false`,
 * ranked solely by its valid dominant matched task-axis score. Unknown scores
 * are not ranked; unmatched tasks return `undefined`. Ties retain datasheet order.
 * Metadata does not establish authentication or model readiness.
 * Without an LLM service or eligible route, return `undefined`
 * so the caller can apply its fallback policy. No credentials are read.
 * @param taskText - the delegation task text scored against datasheet entries.
 * @param allowedRoutes - exact approved routes eligible for selection.
 * @returns the child provider/model options, or `undefined` when no researched route is eligible.
 */
resolveAutoRoute( taskText: string, allowedRoutes: readonly { provider: string; model: string }[], ): Promise<AgentOptions | undefined>

/**
 * Rank exact approved routes using the same advisory score as {@link resolveAutoRoute}.
 * Duplicate routes appear once at their highest eligible score; ties retain datasheet order.
 * Results are detached suggestions, not authorization, readiness, or reservations.
 * Consumers must recheck policy and lifecycle before probing or starting a route.
 * This method makes no model or network calls.
 * @param taskText - the delegation task text scored against datasheet entries.
 * @param allowedRoutes - exact approved routes eligible for selection.
 * @returns ranked provider/model pairs, or an empty array when none qualify.
 */
rankAutoRoutes( taskText: string, allowedRoutes: readonly { provider: string; model: string }[], ): Promise<Array<{ provider: string; model: string }>>

/**
 * Reload the bounded research sidecar after an explicit refresh. A failed or
 * invalid reload leaves the prior research and the manual sheet unchanged.
 * A newer reload supersedes an older in-flight reload, even if the newer one fails.
 * @returns after the validated sidecar replaces the current research snapshot.
 * @throws when the sidecar is missing, unreadable, oversized, invalid, stale, or superseded.
 */
async refreshResearchSidecar(): Promise<void>
```

Types: [AgentOptions](core.md)

Source: [`packages/subagent/model-intel/src/index.ts`](../../packages/subagent/model-intel/src/index.ts)

<a id="ctxsubagentmodelselection--subagentmodelselectionconfig"></a>

### `ctx.subagentModelSelection` — `SubagentModelSelectionConfig`

Host settings owner that keeps every live Agent Session's recorded authorization equal to the current Settings. It records on Agent publication (fresh, resumed, seeded, and child Sessions alike) before the first model request, where invalid Settings reject publication. On activation and after each Settings edit it records for every live Agent; invalid Settings then revoke live authorizations, and a Session whose append fails is logged and skipped.

```ts cordis-catalog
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
captureApprovedRoutes(agent: Agent): ApprovedRouteCapture

/**
 * Read the current, durably reconciled authorization for an exact live Agent.
 * @param agent - live Agent whose Session owns the authorization.
 * @returns detached approved routes, or undefined when selection is disabled.
 * @throws when Settings or the Session decision is invalid, stale, or unavailable.
 */
routesFor(agent: Agent): readonly AllowedModelRoute[] | undefined
```

Types: [Agent](core.md)

Source: [`packages/subagent/tool-subagent/src/model-selection-settings.ts`](../../packages/subagent/tool-subagent/src/model-selection-settings.ts)

<a id="ctxsubagents--subagentruntime"></a>

### `ctx.subagents` — `SubagentRuntime`

Named provider registry with managed activations, durable discovery, and local child messaging.

```ts cordis-catalog
/**
 * Read process-local identity for a local managed child.
 * @param child - exact Agent object, not a Session id.
 * @returns the direct parent captured at materialization, or undefined for an unmarked Agent.
 */
managedRouteSubject(child: Agent): Agent | undefined

/**
 * Resolve a delegation tool's depth policy against the current user setting.
 * @param configured - Explicit tool limit, or provider-managed for external delegation.
 * @returns The numeric limit, or undefined when the provider owns depth enforcement.
 */
resolveMaxDepth(configured?: number | 'provider-managed'): number | undefined

/**
 * Start a local child under its reserved identity.
 * @param spec - local task, reserved child id, and result recipient.
 * @param admission - Optional synchronous, side-effect-free check for this start only; omitted adds no check.
 * @returns activation with its accepted initial message id.
 */
startActivation(spec: SubagentActivationSpec & { readonly childId: SessionId }, admission?: (child?: Agent) => void): Promise<SubagentActivation & { readonly messageId: MessageId }>

/**
 * Start a local or external child.
 * @param spec - task, backend, and result recipient.
 * @param admission - Optional synchronous, side-effect-free check for this start only; omitted adds no check.
 * @returns activation with a message id only for local children.
 */
startActivation(spec: SubagentActivationSpec, admission?: (child?: Agent) => void): Promise<SubagentActivation>

/**
 * Register synchronous, side-effect-free admission for every startActivation caller, including workflows.
 * Each guard captures operation-local inputs and returns a recheck run once per
 * cutoff, before the invocation-local check and execution after asynchronous setup. Rejections propagate to the caller and
 * release partially created resources. Removal affects subsequent starts.
 * @param owner - plugin context owning the registration and pending checks.
 * @param guard - admission factory and its synchronous pre-start recheck.
 * @returns the registering context's effect disposer.
 */
registerActivationGuard(owner: Context, guard: SubagentActivationGuard): () => void

/**
 * Register admission for parent-to-child Queue and Steer messages. Factories
 * capture before locking or asynchronous resume; checks run at inbox acceptance.
 * Removed registrations reject captured operations but not subsequent messages.
 * Denial preserves resident children and releases newly resumed children.
 * @param owner - context owning the registration and pending checks.
 * @param guard - operation-local factory returning the final synchronous check.
 * @returns the registering context's effect disposer.
 */
registerContinuationGuard(owner: Context, guard: SubagentContinuationGuard): () => void

/**
 * Register an effect-owned synchronous check for child model switches.
 * @param owner - context owning the check and its disposal.
 * @param guard - check invoked after lineage validation and before selection.
 * @returns the effect disposer.
 */
registerModelSwitchGuard(owner: Context, guard: SubagentModelSwitchGuard): () => void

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
resumeStalledChildren(root: Agent, options: ResumeTreeOptions): Promise<SubagentResumeReport>

/**
 * Join progressing descendants without cancelling them. Idle descendants whose
 * inboxes require a later wake stay resident and do not delay host completion.
 * @param parent - the exact parent whose descendant work is observed.
 * @returns whether work was joined; hosts recheck parent idle after true.
 */
async waitForChildren(parent: Agent): Promise<boolean>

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
async sendMessage( sender: Agent, targetId: SessionId, content: ContentBlock[], options: SubagentSendMessageOptions, ): Promise<MessageId>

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
interrupt(targetSessionId: SessionId, authority: SubagentInterruptAuthority): void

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
selectModel(targetSessionId: SessionId, selection: ModelSelection, authority: SubagentAncestorAuthority): void

/**
 * Capture live lineage and policy before asynchronous model preflight.
 * @param targetSessionId - live target child.
 * @param selection - requested complete route.
 * @param authority - exact live ancestor.
 * @returns a synchronous recheck and selection commit.
 */
beginModelSwitch(targetSessionId: SessionId, selection: ModelSelection, authority: SubagentAncestorAuthority): () => void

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
async drainDescendants(parents: readonly Agent[]): Promise<void>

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
async drainChildren(parent: Agent, childIds: readonly SessionId[]): Promise<void>

/**
 * Read the parent's durable direct-child catalog without loading or resuming an Agent.
 * The service owns and releases the live-preferred Session observation.
 * @param parentSessionId - parent whose direct children are requested.
 * @param signal - cancellation forwarded to the Session query.
 * @returns catalog children in parent event order.
 * @throws {@link SubagentError} when query or catalog projection is unavailable.
 * @throws SessionQueryError when the parent cannot be read or the query is cancelled.
 */
listChildren(parentSessionId: SessionId, signal?: AbortSignal): Promise<SubagentCatalogEntry[]>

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
listDescendants(rootSessionId: SessionId, signal?: AbortSignal): Promise<SubagentDescendantListEntry[]>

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
@Remote('prompt') async prompt(request: SubagentPromptRequest, signal: AbortSignal): Promise<SubagentPromptReceipt>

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
@Remote('interruptByParent') interruptByParent( childSessionId: SessionId, parentSessionId: SessionId, mode: 'continuable', ): SubagentInterruptReceipt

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
@Remote('resumeStalled') async resumeStalled(sessionId: SessionId): Promise<SubagentResumeStalledReceipt>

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
@Remote('dismissCatalogChild') dismissCatalogChild(request: SubagentCatalogDismissRequest): Promise<SubagentCatalogDismissReceipt>

/**
 * Register a provider under its name. Registration is effect-scoped and HMR
 * safe; removing a provider blocks new starts but does not revoke runs that
 * were already returned to their holders. Providers without either execution
 * method are rejected with UNSUPPORTED_CAPABILITY before registration.
 * @param provider - the trusted provider implementation.
 * @returns the exact Cordis effect disposer.
 */
registerProvider(provider: SubagentProvider): () => void

/**
 * Look up a provider by name.
 * @param name - the provider name.
 * @returns the provider, or undefined when absent.
 */
getProvider(name: string): SubagentProvider | undefined

/**
 * List registered provider names in insertion order.
 * @returns the registered names.
 */
list(): string[]
```

Types: [Agent](core.md) · [ContentBlock](llm-streaming.md) · [MessageId](llm-streaming.md) · [ModelSelection](core.md) · [SessionId](core.md)

Source: [`packages/subagent/subagent/src/index.ts`](../../packages/subagent/subagent/src/index.ts)

<a id="subagent-events"></a>

### `subagent/*` events

<a id="subagentend--emit"></a>

#### `subagent/end` — emit

A published child settled. Scope-filtered dispatch uses the same delegating parent carrier as `subagent/start`, so the lifecycle pair reaches the same scoped audience.

```ts cordis-catalog
/**
 * A published child settled. Scope-filtered dispatch uses the same delegating
 * parent carrier as `subagent/start`, so the lifecycle pair reaches the
 * same scoped audience.
 * @param info - the run identity and terminal outcome.
 * @mode emit
 */
'subagent/end'(this: Scoped<SubagentRuntime>, info: SubagentRunEndInfo): void
```

Types: [Scoped](scope.md)

Source: [`packages/subagent/subagent/src/index.ts`](../../packages/subagent/subagent/src/index.ts)

<a id="subagentprovider-added--emit"></a>

#### `subagent/provider-added` — emit

A provider became resolvable in the registry.

```ts cordis-catalog
/**
 * A provider became resolvable in the registry.
 * @param provider - the registered provider.
 * @mode emit
 */
'subagent/provider-added'(provider: SubagentProvider): void
```

Source: [`packages/subagent/subagent/src/index.ts`](../../packages/subagent/subagent/src/index.ts)

<a id="subagentprovider-removed--emit"></a>

#### `subagent/provider-removed` — emit

A provider left the registry. Accepted runs remain holder-owned.

```ts cordis-catalog
/**
 * A provider left the registry. Accepted runs remain holder-owned.
 * @param name - the provider name that no longer resolves.
 * @mode emit
 */
'subagent/provider-removed'(name: string): void
```

Source: [`packages/subagent/subagent/src/index.ts`](../../packages/subagent/subagent/src/index.ts)

<a id="subagentstart--emit"></a>

#### `subagent/start` — emit

A provider established a published child. For in-process providers, `ctx.agents.get(info.id)` resolves during this notification. Scope-filtered dispatch keys the carrier by the delegating parent, so a parent-scoped listener observes only its own delegations. Paired with `subagent/end`.

```ts cordis-catalog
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
```

Types: [Scoped](scope.md)

Source: [`packages/subagent/subagent/src/index.ts`](../../packages/subagent/subagent/src/index.ts)
<!-- END GENERATED cordis-surface -->
