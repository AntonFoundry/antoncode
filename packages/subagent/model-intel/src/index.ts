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

import { readFile, stat } from 'node:fs/promises'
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

/** Default axis weights; the winning axis gets 2x over the rest. */
const AXIS_WEIGHTS: Record<TaskAxis, number> = { reasoning: 1, coding: 1, agentic: 1, speed: 0.5 }

/** Resolver settings; historical research settings are accepted but have no effect. */
export interface Config {
  /** Whether the resolver may select a route. */
  enabled?: boolean
  /** Retained for configuration compatibility; no research is scheduled. */
  researchIntervalHours?: number
  /** Retained for configuration compatibility; no research is scheduled. */
  checkIntervalMinutes?: number
  /** Retained for configuration compatibility; no research model is called. */
  researchRoute?: string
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
  /** Historical setting; no research model is called. */
  researchRoute: string
}

/** Cached model-intelligence datasheet and approved-route resolver. */
export class ModelIntelService extends Service {
  static Config: z<Config> = z.object({
    enabled: z.boolean().default(true),
    researchIntervalHours: z.number().min(1).max(2160).default(168),
    checkIntervalMinutes: z.number().min(5).max(1440).default(30),
    researchRoute: z.string().default(''),
  })

  private readonly config: ResolvedConfig
  /** Current datasheet snapshot; test-visible via {@link injectDatasheet}. */
  current: ModelIntelDatasheet = { fetchedAt: '', entries: [] }
  private datasheetMtimeMs = 0

  constructor(ctx: Context, config: ResolvedConfig) {
    super(ctx, 'model-intel')
    this.config = config
  }

  /** Load the existing datasheet on mount without starting research. */
  async [Service.init](): Promise<void> {
    await this.reloadDatasheet()
    this.ctx.fiber.assertActive()
  }

  /**
   * The datasheet loaded at startup, or the explicitly injected replacement.
   * @returns the current in-memory datasheet snapshot.
   */
  getDatasheet(): ModelIntelDatasheet {
    return this.current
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
   * scored against the task text. Metadata does not establish authentication or
   * model readiness. Without an LLM service or eligible route, return `undefined`
   * so the caller can apply its fallback policy. No credentials are read.
   * @param taskText - the delegation task text scored against datasheet entries.
   * @param allowedRoutes - exact approved routes eligible for selection.
   * @returns the child provider/model options, or `undefined` when no researched route is eligible.
   */
  resolveAutoRoute(
    taskText: string,
    allowedRoutes: readonly { provider: string; model: string }[],
  ): Promise<AgentOptions | undefined> {
    if (!this.config.enabled) return Promise.resolve(undefined)
    const entries = this.current.entries
    if (entries.length === 0) return Promise.resolve(undefined)
    const llm = this.ctx.get('llm')
    if (llm === undefined) return Promise.resolve(undefined)
    const providers = llm.listProviders()
    const task = taskText.toLowerCase()
    const axisScores = TASK_AXES.map(axis => ({
      axis,
      weight: AXIS_WEIGHTS[axis],
      hits: AXIS_KEYWORDS[axis].filter(keyword => task.includes(keyword)).length,
    }))
    const dominant = axisScores.filter(a => a.hits > 0).sort((a, b) => b.hits * b.weight - a.hits * a.weight)[0]
    let best: { entry: ModelIntelEntry; score: number } | undefined
    for (const entry of entries) {
      if (!allowedRoutes.some(route => route.provider === entry.provider && route.model === entry.model)) continue
      const provider = providers.find(provider => provider.id === entry.provider)
      if (provider === undefined || provider.authConfigured === false) continue
      const axisOf = (axis: TaskAxis): number => {
        const score = entry[axis]
        return typeof score === 'number' && Number.isFinite(score) && score >= 0 && score <= 100 ? score : 0
      }
      const score = dominant === undefined
        ? axisOf('agentic') * 2 + axisOf('coding')
        : axisScores.reduce((sum, { axis, weight }) => sum + weight * axisOf(axis) * (axis === dominant.axis ? 2 : 0.5), 0)
      if (score > (best?.score ?? -1)) best = { entry, score }
    }
    const winner = best?.entry
    return Promise.resolve(winner === undefined ? undefined : { provider: winner.provider, model: winner.model })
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

export default ModelIntelService
