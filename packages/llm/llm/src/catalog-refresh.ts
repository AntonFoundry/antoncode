/**
 * Scheduled live refresh of the models each provider route can serve.
 *
 * A provider route's advertised models have two possible sources: the bundled
 * catalog the adapter ships, and the provider's own listing endpoint. The
 * bundled catalog is a build artifact — it is accurate on the day it was
 * packaged and drifts as the vendor publishes and retires models. This service
 * makes the listing endpoint authoritative on a cadence so every consumer
 * (settings surfaces, model selectors, subagent model discovery) reads one
 * refreshed answer instead of a snapshot from build time.
 *
 * Sources register per **upstream**, not per route. Two routes that speak the
 * same upstream — an API-key route and a subscription route against the same
 * vendor — share one fetched list, so one refresh answers both and the picker
 * shows the user one identical set.
 *
 * @module dsh-llm/catalog-refresh
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import type { ModelModality } from './types.ts'

/** Default interval between live catalog refreshes: one hour. */
export const DEFAULT_CATALOG_REFRESH_MS = 3_600_000

/** Default deadline of one listing request, which also bounds a picker read. */
export const DEFAULT_CATALOG_TIMEOUT_MS = 15_000

/**
 * Default wait before the first refresh. Long enough for every provider to
 * finish registering, short enough that a freshly started process serves
 * current models within seconds rather than a full interval.
 */
export const DEFAULT_CATALOG_INITIAL_DELAY_MS = 5_000

/**
 * One model an upstream currently lists. Only the id is mandatory: a listing
 * endpoint commonly discloses an id and nothing else, and inventing capacities
 * it never reported would make the selector lie about context limits.
 */
export interface LlmCatalogModel {
  /** Model id the upstream accepts. */
  readonly id: string
  /** Human-readable name, when the listing discloses one. */
  readonly name?: string
  /** Context window in tokens, when the listing discloses it. */
  readonly contextWindow?: number
  /** Maximum output tokens, when the listing discloses it. */
  readonly maxTokens?: number
  /** Accepted input modalities, when the listing discloses them. */
  readonly inputModalities?: readonly ModelModality[]
}

/** One successful or attempted upstream fetch. */
export interface LlmCatalogSnapshot {
  /** Models the upstream listed, in upstream order. */
  readonly models: readonly LlmCatalogModel[]
  /** Wall-clock time this listing was observed. */
  readonly fetchedAt: number
}

/** What a consumer reads for one upstream. */
export interface LlmCatalogState {
  /** Last successful listing; `undefined` when the upstream was never reached. */
  readonly catalog: LlmCatalogSnapshot | undefined
  /** Message of the latest failure on a currently failing streak. */
  readonly failure: string | undefined
}

/** Registration handle for one upstream source. */
export interface LlmCatalogSourceHandle {
  /** Withdraw this source; the last listing it produced is dropped. */
  (): void
}

/**
 * What one in-flight or settled refresh produced. Kept separate from
 * {@link LlmCatalogState} so the scheduler can log a failure once per streak
 * while readers only ever see the resulting state.
 */
interface RefreshOutcome {
  readonly models: readonly LlmCatalogModel[] | undefined
  readonly failure: string | undefined
}

/** Book-keeping for one upstream. */
interface Upstream {
  /** Fetch functions contributed by every route on this upstream. */
  readonly sources: Set<(signal: AbortSignal) => Promise<readonly LlmCatalogModel[]>>
  /** Routes that advertise this upstream, for change notification. */
  readonly routes: Set<string>
  /** Last successful listing. */
  catalog: LlmCatalogSnapshot | undefined
  /** Latest failure on the current streak, or `undefined` when healthy. */
  failure: string | undefined
  /** In-flight refresh; single-flight per upstream. */
  inflight: Promise<RefreshOutcome> | undefined
  /** Whether the current failing streak already produced its one log line. */
  logged: boolean
}

/**
 * Validate one refresh interval.
 * @param value - candidate interval in milliseconds.
 * @returns the validated interval.
 * @throws Error when the value is not a positive integer within the timer ceiling.
 */
export function resolveCatalogRefreshMs(value: number | undefined): number {
  const refreshMs = value ?? DEFAULT_CATALOG_REFRESH_MS
  if (!Number.isSafeInteger(refreshMs) || refreshMs <= 0 || refreshMs > MAX_TIMER_DELAY_MS) {
    throw new Error(
      `llm: catalogRefreshMs must be a positive integer no greater than ${MAX_TIMER_DELAY_MS}`,
    )
  }
  return refreshMs
}

/**
 * Validate one request deadline.
 * @param value - candidate deadline in milliseconds.
 * @returns the validated deadline.
 * @throws Error when the value is not a positive integer within the timer ceiling.
 */
export function resolveCatalogTimeoutMs(value: number | undefined): number {
  const timeoutMs = value ?? DEFAULT_CATALOG_TIMEOUT_MS
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMER_DELAY_MS) {
    throw new Error(
      `llm: catalogTimeoutMs must be a positive integer no greater than ${MAX_TIMER_DELAY_MS}`,
    )
  }
  return timeoutMs
}

/** Config of the catalog refresh service. */
export interface CatalogRefreshConfig {
  /**
   * Interval between live catalog refreshes, in milliseconds (default one hour).
   * A read one interval after the last success refreshes before answering.
   */
  catalogRefreshMs?: number
  /**
   * Deadline of one listing request, in milliseconds (default fifteen seconds).
   * It bounds how long a picker read waits for a slow upstream.
   */
  catalogTimeoutMs?: number
  /**
   * Wait before the first refresh, in milliseconds (default five seconds).
   * Providers register their sources during their own mount, so an immediate
   * fetch would find nothing to ask about.
   */
  catalogInitialDelayMs?: number
}

/** Schema of {@link CatalogRefreshConfig}. */
export const catalogRefreshConfig: z<CatalogRefreshConfig> = z.object({
  catalogRefreshMs: z.number().step(1).min(1).max(MAX_TIMER_DELAY_MS).default(DEFAULT_CATALOG_REFRESH_MS),
  catalogTimeoutMs: z.number().step(1).min(1).max(MAX_TIMER_DELAY_MS).default(DEFAULT_CATALOG_TIMEOUT_MS),
  catalogInitialDelayMs: z.number().step(1).min(0).max(MAX_TIMER_DELAY_MS).default(DEFAULT_CATALOG_INITIAL_DELAY_MS),
})

/**
 * Scheduled, single-flight, per-upstream model catalog refresher.
 *
 * A failed refresh never shrinks the advertised set: the last successful
 * listing keeps serving (and a route that never succeeded keeps its bundled
 * catalog), because a transient network error must not empty a user's picker.
 */
export class CatalogRefresher {
  private readonly upstreams = new Map<string, Upstream>()
  private readonly routes = new Map<string, string>()
  private readonly logger: Context['logger']
  private readonly refreshMs: number
  private readonly timeoutMs: number
  private readonly initialDelayMs: number
  private timer: ReturnType<typeof setInterval> | undefined
  private stopped = false
  private armed = false
  private firstTick: ReturnType<typeof setTimeout> | undefined

  /**
   * @param ctx - owning context, used for logging.
   * @param config - validated refresh configuration.
   */
  constructor(private readonly ctx: Context, config: CatalogRefreshConfig) {
    this.logger = ctx.logger
    this.refreshMs = resolveCatalogRefreshMs(config.catalogRefreshMs)
    this.timeoutMs = resolveCatalogTimeoutMs(config.catalogTimeoutMs)
    this.initialDelayMs = config.catalogInitialDelayMs ?? DEFAULT_CATALOG_INITIAL_DELAY_MS
  }

  /**
   * Register one route as a consumer of an upstream, together with the fetch
   * that interrogates it. Several routes may share one upstream; the first
   * fetch registered for it is used, because they all describe the same list.
   * @param route - provider route whose advertised models this upstream answers.
   * @param upstream - stable upstream identity shared by every route on it.
   * @param fetchModels - interrogates the upstream; must honour `signal`.
   * @returns the handle that withdraws this registration.
   */
  register(
    route: string,
    upstream: string,
    fetchModels: (signal: AbortSignal) => Promise<readonly LlmCatalogModel[]>,
  ): LlmCatalogSourceHandle {
    if (route.length === 0) throw new Error('llm: a catalog source needs a non-empty route')
    if (upstream.length === 0) throw new Error('llm: a catalog source needs a non-empty upstream')
    const owners = this.routes.get(route)
    if (owners !== undefined && owners !== upstream) {
      throw new Error(
        `llm: route "${route}" already follows upstream "${owners}" and cannot also follow "${upstream}"`,
      )
    }
    this.routes.set(route, upstream)
    const entry = this.entry(upstream)
    entry.sources.add(fetchModels)
    entry.routes.add(route)
    this.schedule()

    let released = false
    return () => {
      if (released) return
      released = true
      entry.sources.delete(fetchModels)
      entry.routes.delete(route)
      if (this.routes.get(route) === upstream) this.routes.delete(route)
      // The upstream itself outlives its sources: its last listing still
      // answers readers until nothing observes it, so a route that is merely
      // re-registered (a settings edit) keeps showing the same models.
      if (entry.sources.size === 0 && entry.routes.size === 0) {
        this.upstreams.delete(upstream)
      }
      if (this.upstreams.size === 0) this.disarm()
    }
  }

  /**
   * Read the current state of one upstream.
   * @param upstream - upstream identity named at registration.
   * @returns the last listing and the latest failure, if any.
   */
  state(upstream: string): LlmCatalogState {
    const entry = this.upstreams.get(upstream)
    if (entry === undefined) return { catalog: undefined, failure: undefined }
    return { catalog: entry.catalog, failure: entry.failure }
  }

  /**
   * Read the state that answers one route.
   * @param route - provider route.
   * @returns the state of the upstream this route follows, or an empty state.
   */
  routeState(route: string): LlmCatalogState {
    const upstream = this.routes.get(route)
    return upstream === undefined ? { catalog: undefined, failure: undefined } : this.state(upstream)
  }

  /**
   * Refresh one upstream now, joining an in-flight refresh instead of starting
   * a second request. Never throws: a failure is recorded and reported.
   * @param upstream - upstream identity.
   * @returns the outcome, with `models` undefined when nothing succeeded.
   */
  async refresh(upstream: string): Promise<RefreshOutcome> {
    const entry = this.upstreams.get(upstream)
    if (entry === undefined) return { models: undefined, failure: undefined }
    // A run is what justifies a cadence: a route that registers a source but
    // is never read schedules nothing and holds no timer.

    if (entry.inflight !== undefined) return entry.inflight
    const task = this.run(upstream, entry).finally(() => {
      entry.inflight = undefined
    })
    entry.inflight = task
    return task
  }

  /**
   * Refresh every registered upstream, one after another. Sequential rather
   * than concurrent so a tick cannot burst dozens of simultaneous requests.
   * Changed upstreams notify their registered routes through `llm/models-updated`.
   * @returns the upstreams whose refresh changed what readers see.
   */
  async refreshAll(): Promise<string[]> {
    const changed: string[] = []
    for (const upstream of [...this.upstreams.keys()]) {
      const before = this.upstreams.get(upstream)?.catalog?.models
      const outcome = await this.refresh(upstream)
      if (outcome.models !== undefined && !sameModels(before, outcome.models)) changed.push(upstream)
    }
    for (const [route, upstream] of this.routes) {
      if (changed.includes(upstream)) this.ctx.emit('llm/models-updated', route)
    }
    return changed
  }

  /** Perform one upstream refresh, recording success or failure. */
  private async run(upstream: string, entry: Upstream): Promise<RefreshOutcome> {
    const sources = [...entry.sources]
    if (sources.length === 0) return { models: undefined, failure: entry.failure }
    // An upstream listing is one request per interval; a stall is cancelled so
    // a wedged endpoint cannot occupy the only in-flight slot forever.
    const controller = new AbortController()
    const timer = setTimeout(() => { controller.abort(new Error('catalog refresh timed out')) }, this.timeoutMs)
    let failure: string | undefined
    try {
      // Routes on one upstream present different credentials — an API-key
      // route has a key while a subscription route may have no session, and
      // the reverse. Trying each in registration order lets whichever route
      // can authenticate answer the one shared list.
      for (const fetchModels of sources) {
        try {
          const models = await fetchModels(controller.signal)
          // An empty listing is not a successful refresh of a non-empty
          // catalog: most likely the endpoint answered a shape this build
          // cannot read. Try the next source, then keep the previous list
          // rather than emptying the picker.
          if (models.length === 0) {
            failure = 'the upstream listed no models'
            continue
          }
          entry.catalog = { models, fetchedAt: Date.now() }
          entry.failure = undefined
          entry.logged = false
          return { models, failure: undefined }
        } catch (error: unknown) {
          if (controller.signal.aborted) return this.fail(upstream, entry, 'the catalog refresh timed out')
          failure = error instanceof Error ? error.message : String(error)
        }
      }
      return this.fail(upstream, entry, failure ?? 'no source could list the upstream')
    } finally {
      clearTimeout(timer)
    }
  }

  /** Record a failure, logging only the first one of a streak. */
  private fail(upstream: string, entry: Upstream, message: string): RefreshOutcome {
    entry.failure = message
    if (!entry.logged) {
      entry.logged = true
      // Retained-last-known-good is the point of this branch: say so once, so
      // an operator knows the list they see is older than the interval.
      this.logger.warn(
        `llm: live model catalog for "${upstream}" could not be refreshed (${message});`
        + ' continuing to serve the last known list',
      )
    }
    return { models: undefined, failure: message }
  }

  /** Get or create the book-keeping for one upstream. */
  private entry(upstream: string): Upstream {
    const existing = this.upstreams.get(upstream)
    if (existing !== undefined) return existing
    const created: Upstream = {
      sources: new Set(),
      routes: new Set(),
      catalog: undefined,
      failure: undefined,
      inflight: undefined,
      logged: false,
    }
    this.upstreams.set(upstream, created)
    return created
  }

  /**
   * List routes that currently follow an upstream catalog.
   * @returns route identifiers for change notification.
   */
  registeredRoutes(): string[] {
    return [...this.routes.keys()]
  }

  /**
   * Name the upstream one route follows.
   * @param route - provider route.
   * @returns the upstream identity, or `undefined` when the route follows none.
   */
  upstreamOf(route: string): string | undefined {
    return this.routes.get(route)
  }

  /**
   * Start the recurring refresh.
   *
   * The first refresh is kicked off in the background and deliberately not
   * awaited: providers register their sources during their own mount, and a
   * registry read must stay a local operation. Readers that arrive before the
   * first listing lands see the adapter's bundled catalog, which is accurate
   * about what this build can serve — the refresh replaces it as soon as the
   * upstream answers, and `llm/models-updated` tells consumers to re-read.
   * @returns the disposer that stops the schedule.
   */
  start(): () => void {
    // No timer is created here. A context that mounts the registry without any
    // listable provider registers no source, and must hold no timer at all;
    // the schedule starts with the first source (see `schedule`).
    this.stopped = false
    return () => {
      this.stopped = true
      this.disarm()
    }
  }

  /**
   * Start following the cadence now that a source exists: one short deferred
   * refresh, then the recurring interval. Deferring the first fetch matters
   * because providers register their sources during their own mount.
   */
  private schedule(): void {
    if (this.stopped || this.armed) return
    this.armed = true
    this.firstTick = setTimeout(() => {
      void this.refreshAll().catch(() => { /* failures are recorded per upstream */ })
    }, this.initialDelayMs)
    this.firstTick.unref()
    this.timer = setInterval(() => {
      void this.refreshAll().catch(() => { /* failures are recorded per upstream */ })
    }, this.refreshMs)
    // A refresh cadence must never keep a process alive on its own.
    this.timer.unref()
  }

  /** Stop the deferred and recurring ticks. */
  private disarm(): void {
    this.armed = false
    if (this.firstTick !== undefined) clearTimeout(this.firstTick)
    this.firstTick = undefined
    if (this.timer !== undefined) clearInterval(this.timer)
    this.timer = undefined
  }
}

/**
 * Compare two listings by id and name only: capacities the upstream does not
 * report are absent on both sides, so an unchanged set of ids is unchanged.
 * @param before - previous model list.
 * @param after - newly fetched model list.
 * @returns whether the two lists are equivalent for readers.
 */
function sameModels(
  before: readonly LlmCatalogModel[] | undefined,
  after: readonly LlmCatalogModel[],
): boolean {
  if (before === undefined) return false
  if (before.length !== after.length) return false
  return before.every((model, index) => {
    const next = after[index]
    return next !== undefined && model.id === next.id && model.name === next.name
  })
}
