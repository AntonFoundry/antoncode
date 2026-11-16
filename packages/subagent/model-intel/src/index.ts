/**
 * Model intelligence reads a previously prepared strength datasheet and
 * selects approved child routes for `auto` delegation. The datasheet lives at
 * `$DSH_HOME/model-intel.json`; no background research or model call runs.
 *
 * `resolveAutoRoute` answers the subagent tool's `auto` selection: datasheet
 * entries scored against the delegation's task text, restricted to providers
 * whose credential actually resolves — a provider without a usable key is
 * skipped, never guessed at.
 * @module @deepseek-ai/dsh-model-intel
 */

import { readFileSync } from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { parse as parseYaml } from 'yaml'
import type { CredentialRef } from '@deepseek-ai/dsh-credentials'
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

/** Credential-reference defaults for natively-mounted provider families. */
const NATIVE_PROVIDER_CREDENTIALS: Record<string, string> = {
  'deepseek-official': 'DEEPSEEK_API_KEY',
  'deepseek': 'DEEPSEEK_API_KEY',
  'openai': 'OPENAI_API_KEY',
  'anthropic': 'ANTHROPIC_API_KEY',
  'openrouter': 'OPENROUTER_API_KEY',
  'openrouter-free': 'OPENROUTER_FREE_API_KEY',
  'zai': 'ZAI_API_KEY',
  'kimi-coding': 'KIMI_CODING_API_KEY',
  'qwen-token-plan': 'QWEN_TOKEN_PLAN_API_KEY',
  'qwen-token-plan-individual': 'QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY',
  'codex': 'CODEX_API_KEY',
}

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

/** Three hours: how long a credential-resolution verdict stays cached. */
const CREDENTIAL_CACHE_MS = 3 * 60 * 60_000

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
  private credentialVerdicts = new Map<string, { ok: boolean; at: number }>()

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
   * datasheet entry among providers whose credential resolves, scored against
   * the task text. `undefined` = no eligible researched route (caller falls
   * back to parent inheritance).
   * @param taskText - the delegation task text scored against datasheet entries.
   * @param allowedRoutes - exact approved routes eligible for selection.
   * @returns the child provider/model options, or `undefined` when no researched route is eligible.
   */
  async resolveAutoRoute(
    taskText: string,
    allowedRoutes: readonly { provider: string; model: string }[],
  ): Promise<AgentOptions | undefined> {
    if (!this.config.enabled) return undefined
    const entries = this.current.entries
    if (entries.length === 0) return undefined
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
      if (!(await this.providerHasCredential(entry.provider))) continue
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
    return winner === undefined ? undefined : { provider: winner.provider, model: winner.model }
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

  /** Whether one provider currently has a usable credential (cached verdict). */
  private async providerHasCredential(provider: string): Promise<boolean> {
    const cached = this.credentialVerdicts.get(provider)
    if (cached !== undefined && Date.now() - cached.at < CREDENTIAL_CACHE_MS) return cached.ok
    const ref = this.credentialRefFor(provider)
    let ok = false
    if (ref !== undefined) {
      try {
        const credentials = this.ctx.get('credentials')
        const resolved = credentials !== undefined ? await credentials.resolve(ref as CredentialRef) : undefined
        ok = resolved !== undefined && resolved.value.length > 0
      } catch {
        ok = false
      }
    }
    this.credentialVerdicts.set(provider, { ok, at: Date.now() })
    return ok
  }

  /** The credential reference one provider resolves through, when known. */
  private credentialRefFor(provider: string): string | undefined {
    for (const section of ['llm-pi-ai', 'llm-models-dev', 'llm-openai', 'llm-codex', 'llm-antigravity']) {
      const profile = this.settingsSection(`${section}.providers`)?.[provider]
      if (profile !== undefined && typeof profile === 'object') {
        const named = (profile as Record<string, unknown>).apiKeyEnv
        if (typeof named === 'string' && named.length > 0) return named
        // A profile with no reference derives `<ROUTE>_API_KEY` (the Models
        // page's rule); an adapter that authenticates otherwise still skips —
        // keyless providers are excluded from auto by design.
        return `${provider.toUpperCase().replace(/-/g, '_')}_API_KEY`
      }
    }
    return NATIVE_PROVIDER_CREDENTIALS[provider]
  }

  /** One settings.yaml section, read straight from the managed document. */
  private settingsSection(path: string): Record<string, unknown> | undefined {
    try {
      const doc = parseYaml(readFileSync(dshHomePath('settings.yaml'), 'utf8')) as Record<string, unknown>
      let node: unknown = doc
      for (const segment of path.split('.')) {
        if (node === undefined || node === null || typeof node !== 'object') return undefined
        node = (node as Record<string, unknown>)[segment]
      }
      return typeof node === 'object' && node !== null ? node as Record<string, unknown> : undefined
    } catch {
      return undefined
    }
  }
}

export default ModelIntelService
