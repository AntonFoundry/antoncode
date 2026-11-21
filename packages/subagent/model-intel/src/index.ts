/**
 * Model intelligence reads a previously prepared strength datasheet and
 * selects approved child routes for `auto` delegation. The datasheet lives at
 * `$DSH_HOME/model-intel.json`; no background research or model call runs.
 *
 * `resolveAutoRoute` answers the subagent tool's `auto` selection: datasheet
 * entries scored against the delegation's task text, restricted to registered
 * providers not explicitly marked unconfigured by their adapter. Selection is
 * advisory: authentication and model availability remain dispatch-time checks.
 * @module @deepseek-ai/dsh-model-intel
 */

import { open, readFile, stat } from 'node:fs/promises'
import { readCalibrationRecords } from './calibration-store.ts'
import type { CalibrationRecord, CalibrationStoreOptions } from './calibration-store.ts'
import { parseResearchEntries, prepareResearchInput } from './research-data.ts'
import type { ResearchLimits, ResearchedEntry, ResearchSource } from './research-data.ts'
import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import type {} from '@deepseek-ai/dsh-llm'
import type { AgentOptions } from '@deepseek-ai/dsh-agent'

declare module '@deepseek-ai/cordis' {
  interface Context {
    'model-intel': ModelIntelService
  }
}

/** One researched model route. Strength axes are 0-100; absent = unassessed. */
export interface ModelIntelEntry {
  provider: string
  model: string
  reasoning?: number
  coding?: number
  agentic?: number
  speed?: number
  contextWindow?: number
  notes?: string
}

/** The persisted datasheet document. */
export interface ModelIntelDatasheet {
  /** ISO-8601 timestamp supplied by the datasheet author. */
  fetchedAt: string
  entries: ModelIntelEntry[]
}

/** Task-keyword families the resolver scores against. */
const TASK_AXES = ['reasoning', 'coding', 'agentic', 'speed'] as const
type TaskAxis = (typeof TASK_AXES)[number]

/** Keywords per axis; matched case-insensitively against the task text. */
const AXIS_KEYWORDS: Record<TaskAxis, readonly string[]> = {
  reasoning: ['research', 'analyz', 'investigat', 'compare', 'evaluat', 'design', 'architect', 'plan', 'review', 'audit', 'trade-off', 'tradeoff'],
  coding: ['code', 'implement', 'refactor', 'bug', 'fix', 'typescript', 'test', 'compile', 'migrat', 'debug', 'function', 'api'],
  agentic: ['delegate', 'workflow', 'multi-step', 'orchestrat', 'terminal', 'deploy', 'run the'],
  speed: ['quick', 'fast', 'summar', 'skim', 'short', 'draft', 'tl;dr'],
}

/** Keyword-hit weights used only to select the dominant task axis. */
const AXIS_WEIGHTS: Record<TaskAxis, number> = { reasoning: 1, coding: 1, agentic: 1, speed: 0.5 }

/** Resolver settings; historical research settings are accepted but have no effect. */
export interface Config {
  /** Whether the resolver may select a route. */
  enabled?: boolean
  /** Retained for configuration compatibility; no research is scheduled. */
  researchIntervalHours?: number
  /** Retained for configuration compatibility; no research is scheduled. */
  checkIntervalMinutes?: number
  /** Maximum age in hours for every source cited by a research sidecar. */
  researchMaxSourceAgeHours?: number
  /** Maximum UTF-8 bytes read from a research sidecar. */
  researchMaxSidecarBytes?: number
  /** Maximum source documents accepted in a research sidecar. */
  researchMaxSources?: number
  /** Maximum assessed routes accepted in a research sidecar. */
  researchMaxEntries?: number
  /** Retained for configuration compatibility; no research model is called. */
  researchRoute?: string
  /** Maximum age in hours of a measured calibration record; defaults to 336 (14 days). */
  calibrationMaxAgeHours?: number
  /** Prefer fresh measured pass rates over advisory research scores in `rankAutoRoutes`. */
  calibrationPreferred?: boolean
}

/**
 * {@link Config} after schema defaulting, where every field is present. Named
 * rather than written as `Required<Config>` so the config catalog can resolve
 * the declared type by name.
 */
export interface ResolvedConfig {
  /** Whether the resolver may select a route. */
  enabled: boolean
  /** Historical setting; no research is scheduled. */
  researchIntervalHours: number
  /** Historical setting; no research is scheduled. */
  checkIntervalMinutes: number
  /** Maximum age in hours for every source cited by a research sidecar. */
  researchMaxSourceAgeHours: number
  /** Maximum UTF-8 bytes read from a research sidecar. */
  researchMaxSidecarBytes: number
  /** Maximum source documents accepted in a research sidecar. */
  researchMaxSources: number
  /** Maximum assessed routes accepted in a research sidecar. */
  researchMaxEntries: number
  /** Historical setting; no research model is called. */
  researchRoute: string
  /** Maximum age in hours of a measured calibration record. */
  calibrationMaxAgeHours: number
  /** Whether fresh measured scores take precedence in automatic ranking. */
  calibrationPreferred: boolean
}

/** Cached model-intelligence datasheet and approved-route resolver. */
export class ModelIntelService extends Service {
  static Config: z<Config> = z.object({
    enabled: z.boolean().default(true),
    researchIntervalHours: z.number().min(1).max(2160).default(168),
    checkIntervalMinutes: z.number().min(5).max(1440).default(30),
    researchMaxSourceAgeHours: z.number().step(1).min(1).max(2160).default(168),
    researchMaxSidecarBytes: z.number().step(1).min(1).max(10_000_000).default(1_000_000),
    researchMaxSources: z.number().step(1).min(1).max(256).default(32),
    researchMaxEntries: z.number().step(1).min(1).max(512).default(128),
    researchRoute: z.string().default(''),
    calibrationMaxAgeHours: z.number().step(1).min(1).max(8760).default(336),
    calibrationPreferred: z.boolean().default(true),
  })

  /** Process-local identity, stable through Context proxies and distinct after replacement. */
  readonly identity: symbol = Symbol('model-intel')
  private readonly config: ResolvedConfig
  /** Current datasheet snapshot; test-visible via {@link injectDatasheet}. */
  current: ModelIntelDatasheet = { fetchedAt: '', entries: [] }
  private datasheetMtimeMs = 0
  private research: { entries: ResearchedEntry[]; oldestSource: number; generatedAt: number } | undefined
  private researchReloadRevision = 0
  private measured: readonly CalibrationRecord[] = []

  constructor(ctx: Context, config: ResolvedConfig) {
    super(ctx, 'model-intel')
    this.config = config
  }

  /** Load the existing datasheet on mount without starting research. */
  async [Service.init](): Promise<void> {
    await this.reloadDatasheet()
    try {
      await this.refreshResearchSidecar()
    } catch {
      // A missing, unreadable, or invalid optional sidecar adds no research.
    }
    await this.refreshMeasured()
    this.ctx.fiber.assertActive()
  }

  /**
   * Re-read measured calibration records. A failed or invalid read leaves the
   * prior snapshot unchanged; expiry is enforced on every read.
   * @returns the number of fresh records now available.
   */
  async refreshMeasured(): Promise<number> {
    const options: CalibrationStoreOptions = { maxAgeHours: this.config.calibrationMaxAgeHours }
    const records = await readCalibrationRecords(options)
    if (records.length === 0 && this.measured.length === 0) return 0
    this.measured = records
    return records.length
  }

  /**
   * Read the fresh measured record for one exact route and effort.
   * @param provider - exact provider id.
   * @param model - exact model id.
   * @param effort - reasoning effort id, or empty for the default.
   * @returns the record, or undefined when no fresh measurement exists.
   */
  measuredRecord(provider: string, model: string, effort: string = ''): CalibrationRecord | undefined {
    return this.measured.find(record => record.provider === provider && record.model === model && record.effort === effort)
  }

  /**
   * Replace the in-memory measured snapshot. Test and calibration seam.
   * @param records - complete fresh record set.
   */
  injectMeasured(records: readonly CalibrationRecord[]): void {
    this.measured = [...records]
  }

  /**
   * Merge fresh research-only routes after the manual datasheet. A manual route
   * wins in full. The shared date is conservative across all included entries.
   * @returns the current merged advisory snapshot.
   */
  getDatasheet(): ModelIntelDatasheet {
    const research = this.research
    const now = Date.now()
    if (research === undefined || research.generatedAt > now || research.oldestSource > now
      || now - research.oldestSource > this.config.researchMaxSourceAgeHours * 3_600_000) return this.current
    const routes = new Set(this.current.entries.map(entry => JSON.stringify([entry.provider, entry.model])))
    const added = research.entries.filter(entry => !routes.has(JSON.stringify([entry.provider, entry.model])))
    if (added.length === 0) return this.current
    const manualTime = this.current.entries.length === 0 ? Infinity : Date.parse(this.current.fetchedAt)
    const oldest = Number.isFinite(manualTime) ? Math.min(manualTime, research.oldestSource) : this.current.entries.length === 0
      ? research.oldestSource : NaN
    return { fetchedAt: Number.isFinite(oldest) ? new Date(oldest).toISOString() : '', entries: [...this.current.entries, ...added] }
  }

  /**
   * Count supplied research routes overridden by the loaded manual datasheet.
   * @param routes - exact provider/model pairs in the research result.
   * @returns the number of supplied routes whose manual entry takes precedence.
   */
  countManualOverrides(routes: readonly { provider: string; model: string }[]): number {
    const manual = new Set(this.current.entries.map(entry => JSON.stringify([entry.provider, entry.model])))
    return routes.filter(route => manual.has(JSON.stringify([route.provider, route.model]))).length
  }

  /**
   * Read the configured validation bounds for a research sidecar.
   * @returns detached byte, source, entry and source-age limits.
   */
  researchReadLimits(): { maxBytes: number; maxSources: number; maxEntries: number; maxSourceAgeHours: number } {
    return {
      maxBytes: this.config.researchMaxSidecarBytes,
      maxSources: this.config.researchMaxSources,
      maxEntries: this.config.researchMaxEntries,
      maxSourceAgeHours: this.config.researchMaxSourceAgeHours,
    }
  }

  /**
   * Replace the in-memory datasheet wholesale. Test and invariant seam: the
   * caller supplies a complete replacement for the current process.
   * @param datasheet - the snapshot to install as the current datasheet.
   */
  injectDatasheet(datasheet: ModelIntelDatasheet): void {
    this.current = datasheet
  }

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
  resolveAutoRoute(
    taskText: string,
    allowedRoutes: readonly { provider: string; model: string }[],
  ): Promise<AgentOptions | undefined> {
    return this.rankAutoRoutes(taskText, allowedRoutes).then(routes => routes[0])
  }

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
  rankAutoRoutes(
    taskText: string,
    allowedRoutes: readonly { provider: string; model: string }[],
  ): Promise<Array<{ provider: string; model: string }>> {
    if (!this.config.enabled) return Promise.resolve([])
    const entries = this.getDatasheet().entries
    if (entries.length === 0) return Promise.resolve([])
    const llm = this.ctx.get('llm')
    if (llm === undefined) return Promise.resolve([])
    const providers = llm.listProviders()
    const task = taskText.toLowerCase()
    const axisScores = TASK_AXES.map(axis => ({
      axis,
      weight: AXIS_WEIGHTS[axis],
      hits: AXIS_KEYWORDS[axis].filter(keyword => task.includes(keyword)).length,
    }))
    const dominant = axisScores.filter(a => a.hits > 0).sort((a, b) => b.hits * b.weight - a.hits * a.weight)[0]
    if (dominant === undefined) return Promise.resolve([])
    const candidates: Array<{ entry: ModelIntelEntry; score: number }> = []
    for (const entry of entries) {
      if (!allowedRoutes.some(route => route.provider === entry.provider && route.model === entry.model)) continue
      const provider = providers.find(provider => provider.id === entry.provider)
      if (provider === undefined || provider.authConfigured === false) continue
      const advisory = entry[dominant.axis]
      const validAdvisory = typeof advisory === 'number' && Number.isFinite(advisory) && advisory >= 0 && advisory <= 100
      const measured = this.config.calibrationPreferred && dominant.axis !== 'speed'
        ? this.measuredRecord(entry.provider, entry.model)?.axes[dominant.axis] : undefined
      const validMeasured = measured !== undefined && measured.samples > 0 && Number.isFinite(measured.passRate)
      if (!validAdvisory && !validMeasured) continue
      const score = validMeasured ? measured.passRate * 100 : advisory as number
      candidates.push({ entry, score })
    }
    candidates.sort((a, b) => b.score - a.score)
    const seen = new Set<string>()
    const routes: Array<{ provider: string; model: string }> = []
    for (const { entry } of candidates) {
      const key = JSON.stringify([entry.provider, entry.model])
      if (seen.has(key)) continue
      seen.add(key)
      routes.push({ provider: entry.provider, model: entry.model })
    }
    return Promise.resolve(routes)
  }

  /**
   * Reload the bounded research sidecar after an explicit refresh. A failed or
   * invalid reload leaves the prior research and the manual sheet unchanged.
   * A newer reload supersedes an older in-flight reload, even if the newer one fails.
   * @returns after the validated sidecar replaces the current research snapshot.
   * @throws when the sidecar is missing, unreadable, oversized, invalid, stale, or superseded.
   */
  async refreshResearchSidecar(): Promise<void> {
    const revision = ++this.researchReloadRevision
    const maxBytes = this.config.researchMaxSidecarBytes
    const maxAge = this.config.researchMaxSourceAgeHours
    {
      const handle = await open(dshHomePath('model-intel-research.json'), 'r')
      let parsed: unknown
      try {
        const buffer = Buffer.alloc(maxBytes + 1)
        let length = 0
        while (length < buffer.length) {
          const { bytesRead } = await handle.read(buffer, length, buffer.length - length, null)
          if (bytesRead === 0) break
          length += bytesRead
        }
        if (length > maxBytes) throw new Error('Research sidecar exceeds configured byte limit')
        parsed = JSON.parse(buffer.subarray(0, length).toString('utf8'))
      } finally {
        await handle.close()
      }
      if (!isRecord(parsed) || Object.keys(parsed).some(key => !['version', 'fetchedAt', 'sessionId', 'researchRoute', 'sources', 'entries'].includes(key))
        || parsed.version !== 1 || typeof parsed.fetchedAt !== 'string'
        || typeof parsed.sessionId !== 'string' || parsed.sessionId.trim().length === 0
        || !isRecord(parsed.researchRoute) || Object.keys(parsed.researchRoute).some(key => key !== 'provider' && key !== 'model')
        || typeof parsed.researchRoute.provider !== 'string' || parsed.researchRoute.provider.trim() !== parsed.researchRoute.provider
        || parsed.researchRoute.provider.length === 0 || typeof parsed.researchRoute.model !== 'string'
        || parsed.researchRoute.model.trim() !== parsed.researchRoute.model || parsed.researchRoute.model.length === 0
        || !Array.isArray(parsed.sources) || !Array.isArray(parsed.entries)) throw new Error('Invalid research sidecar')
      const generatedAt = Date.parse(parsed.fetchedAt)
      const now = Date.now()
      if (!Number.isFinite(generatedAt) || generatedAt > now || parsed.sources.length === 0
        || parsed.sources.length > this.config.researchMaxSources || parsed.entries.length > this.config.researchMaxEntries) {
        throw new Error('Research sidecar has invalid timestamp or item count')
      }
      const sources: ResearchSource[] = parsed.sources.map((source: unknown) => {
        if (!isRecord(source) || Object.keys(source).some(key => key !== 'url' && key !== 'fetchedAt')
          || typeof source.url !== 'string' || typeof source.fetchedAt !== 'string') throw new Error('Invalid research source')
        return { url: source.url, fetchedAt: source.fetchedAt, text: 'recorded source' }
      })
      const entries = parsed.entries
      const routes = entries.map((entry: unknown) => {
        if (!isRecord(entry) || typeof entry.provider !== 'string' || !entry.provider.trim() || entry.provider.trim() !== entry.provider
          || typeof entry.model !== 'string' || !entry.model.trim() || entry.model.trim() !== entry.model) throw new Error('Invalid research route')
        return { provider: entry.provider, model: entry.model }
      })
      const limits: ResearchLimits = {
        timeoutMs: 1, maxSteps: 1, maxOutputTokens: 1, maxInputBytes: maxBytes * 2,
        maxOutputBytes: maxBytes, maxSources: this.config.researchMaxSources,
        maxEntries: this.config.researchMaxEntries, maxSourceAgeHours: maxAge,
      }
      const checked = prepareResearchInput(sources, routes, limits, now)
      const validated = parseResearchEntries({ entries }, checked.routes, checked.sources, limits)
      const sourceDates = new Map(checked.sources.map(source => [source.url, Date.parse(source.fetchedAt)]))
      const timestamps = validated.flatMap(entry => entry.sources.map(url => sourceDates.get(url) ?? NaN))
      if (timestamps.some(time => !Number.isFinite(time) || time > generatedAt)) throw new Error('Invalid research source timestamp')
      const oldestSource = timestamps.reduce((oldest, time) => Math.min(oldest, time), Infinity)
      if (!Number.isFinite(oldestSource)) throw new Error('Research sidecar has no cited sources')
      this.ctx.fiber.assertActive()
      if (revision !== this.researchReloadRevision) throw new Error('Research sidecar reload was superseded')
      this.research = { entries: validated, oldestSource, generatedAt }
    }
  }

  /** Re-read the persisted datasheet when its mtime moved. */
  private async reloadDatasheet(): Promise<void> {
    const file = dshHomePath('model-intel.json')
    try {
      const mtime = (await stat(file)).mtimeMs
      if (mtime === this.datasheetMtimeMs) return
      const parsed: unknown = JSON.parse(await readFile(file, 'utf8'))
      if (parsed === null || typeof parsed !== 'object' || !('fetchedAt' in parsed)
        || typeof parsed.fetchedAt !== 'string' || !('entries' in parsed) || !Array.isArray(parsed.entries)) return
      const entries = parsed.entries.filter((entry: unknown): entry is ModelIntelEntry => (
        entry !== null && typeof entry === 'object' && 'provider' in entry && typeof entry.provider === 'string'
        && 'model' in entry && typeof entry.model === 'string'
      ))
      this.current = { fetchedAt: parsed.fetchedAt, entries }
      this.datasheetMtimeMs = mtime
    } catch {
      // An absent or unreadable datasheet leaves the current snapshot unchanged.
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export type { CalibrationRecord, CalibrationStoreOptions, MeasuredAxisScore } from './calibration-store.ts'
export type { CalibrationRoute, CalibrationRunOptions, CalibrationRunResult, TaskOutcome } from './calibration-runner.ts'
export default ModelIntelService
