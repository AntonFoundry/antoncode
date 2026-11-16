/** Approval-gated synthesis of supplied model-capability evidence. */
import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-user-approval'
import { CapabilityResearchRefresh, prepareResearchInput } from '@deepseek-ai/dsh-model-intel/research-refresh'
import type { ResearchLimits, ResearchSource } from '@deepseek-ai/dsh-model-intel/research-refresh'
import { defineTool } from '@deepseek-ai/dsh-tools'
import z from '@deepseek-ai/schemastery'
import type {} from './model-selection-settings.ts'

export const name = 'tool-model-intel-refresh'
export const inject = ['tools', 'agents', 'subagentModelSelection', 'model-intel', 'approval']

/** Explicit limits and model used for an approval-gated research operation. */
export interface Config {
  enabled: boolean
  provider: string
  model: string
  timeoutMs: number
  maxSteps: number
  maxOutputTokens: number
  maxInputBytes: number
  maxOutputBytes: number
  maxSources: number
  maxEntries: number
  maxSourceAgeHours: number
}

/** No model, data source, or spending limit is inferred from model names. */
export const Config: z<Config> = z.object({
  enabled: z.boolean().default(false),
  provider: z.string().default(''),
  model: z.string().default(''),
  timeoutMs: z.number().step(1).min(1).max(2_147_483_647),
  maxSteps: z.number().step(1).min(1),
  maxOutputTokens: z.number().step(1).min(1),
  maxInputBytes: z.number().step(1).min(1),
  maxOutputBytes: z.number().step(1).min(1),
  maxSources: z.number().step(1).min(1),
  maxEntries: z.number().step(1).min(1),
  maxSourceAgeHours: z.number().step(1).min(1),
})

/** Register one explicitly approved, bounded research consumer. */
export function apply(ctx: Context, config: Config): void {
  if (!config.enabled) return
  if (!config.provider.trim() || !config.model.trim()
    || config.provider !== config.provider.trim() || config.model !== config.model.trim()) {
    throw new Error('model-intel refresh requires an explicit normalized provider and model')
  }
  const limits: ResearchLimits = {
    timeoutMs: config.timeoutMs, maxSteps: config.maxSteps, maxOutputTokens: config.maxOutputTokens,
    maxInputBytes: config.maxInputBytes, maxOutputBytes: config.maxOutputBytes,
    maxSources: config.maxSources, maxEntries: config.maxEntries, maxSourceAgeHours: config.maxSourceAgeHours,
  }
  const intel = ctx.get('model-intel')
  if (intel === undefined) throw new Error('model-intel service is unavailable')
  const readLimits = intel.researchReadLimits()
  if (limits.maxOutputBytes > readLimits.maxBytes || limits.maxSources > readLimits.maxSources
    || limits.maxEntries > readLimits.maxEntries || limits.maxSourceAgeHours > readLimits.maxSourceAgeHours) {
    throw new Error('model-intel refresh limits exceed the research reader limits')
  }
  const active: { owner?: Agent } = {}
  const research = new CapabilityResearchRefresh(ctx, {
    enabled: true, route: { provider: config.provider, model: config.model }, limits,
    approvedRoutes: () => {
      ctx.fiber.assertActive()
      if (active.owner === undefined) return []
      return ctx.subagentModelSelection.routesFor(active.owner) ?? []
    },
  })
  ctx.effect(() => () => research.close(), 'model-intel-refresh.owner')
  ctx.tools.register(defineTool({
    name: 'refresh_model_capabilities',
    description: 'Request approval through configured answerers to synthesize supplied non-secret model-capability evidence; an answerer may be automated. Source text appears in the caller and approval logs before the decision. If approved, it is sent to the research model and persisted in a separate Session. A successful refresh replaces the entire research sidecar, including assessments outside the selected targets; manual entries remain unchanged. No sources are fetched automatically.',
    parameters: {
      targets: {
        type: 'array', description: 'Optional exact approved provider/model routes to assess; omit to assess the complete approved list.',
        items: { type: 'object', additionalProperties: false, properties: {
          provider: { type: 'string', required: true }, model: { type: 'string', required: true },
        } },
      },
      sources: {
        type: 'array', required: true, description: 'Explicit, non-secret source documents and their collection timestamps.',
        items: { type: 'object', additionalProperties: false, properties: {
          url: { type: 'string', required: true }, fetchedAt: { type: 'string', required: true }, text: { type: 'string', required: true },
        } },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: {
        sessionId: { type: 'string', required: true }, fetchedAt: { type: 'string', required: true },
        entries: { type: 'integer', required: true }, loaded: { type: 'boolean', required: true },
        manualOverrides: { type: 'integer' },
      } },
      render: (_args, result) => [{ type: 'text', text: result.loaded
        ? `Research sidecar replaced and loaded (${result.entries} routes; ${result.manualOverrides} shadowed by manual entries; ${result.fetchedAt}; Session ${result.sessionId}). Previous research assessments not in this result were removed; manual entries remain unchanged. Scores are unverified advice.`
        : `Research sidecar replaced (${result.entries} routes; ${result.fetchedAt}; Session ${result.sessionId}) but could not be loaded. Previous research assessments not in this result were removed; manual entries remain unchanged. Do not retry automatically.` }],
    },
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      const agent = exec.agent
      if (agent === undefined || ctx.agents.get(agent.id) !== agent) throw new Error('capability research requires the exact live calling Agent')
      if (active.owner !== undefined) throw new Error('capability research is already running')
      const allowed = ctx.subagentModelSelection.routesFor(agent)
      if (allowed === undefined || !allowed.some(route => route.provider === config.provider && route.model === config.model)) {
        throw new Error('capability research requires an active approved-model policy containing the research route')
      }
      const input = prepareResearchInput(args.sources, args.targets ?? allowed, limits, Date.now())
      if (input.routes.some(target => !allowed.some(route => route.provider === target.provider && route.model === target.model))) {
        throw new Error('capability research targets must be approved for this Session')
      }
      const sources: ResearchSource[] = input.sources
      const evidence = sources.map(source => `${source.url} (${Buffer.byteLength(source.text)} bytes, SHA-256 ${createHash('sha256').update(source.text).digest('hex')}):\n${source.text}`).join('\n\n')
      const reason = `Allow one research run using ${config.provider}/${config.model} for ${sources.length} supplied documents? `
        + `The run permits at most ${limits.maxSteps} model requests, ${limits.maxOutputTokens} output tokens per request, `
        + `${limits.maxInputBytes} input bytes and ${limits.maxOutputBytes} output bytes. `
        + 'The caller tool request is already logged; this approval prompt also records the complete source text. '
        + 'If approved, source text will be sent to the research model and persisted in a separate Session. '
        + 'A successful run replaces the entire research sidecar, removing previous assessments not in the new result, including outside the selected targets; manual entries remain unchanged. '
        + `Model calls can incur costs. Target routes: ${JSON.stringify(input.routes)}. Sources:\n${evidence}`
      if (Buffer.byteLength(reason) > 8192) throw new Error('capability research approval details exceed 8192 bytes')
      const outcome = await ctx.approval.request({
        agent, toolName: 'refresh_model_capabilities', callId: exec.callId, signal: exec.signal, reason,
      })
      if (outcome !== 'allowed-once') throw new Error(`capability research was not approved (${outcome})`)
      exec.signal.throwIfAborted()
      ctx.fiber.assertActive()
      // Other calls may enter while approval is pending.
      // oxlint-disable-next-line typescript/no-unnecessary-condition -- another invocation can reserve the owner during await.
      if (active.owner !== undefined) throw new Error('capability research is already running')
      active.owner = agent
      try {
        const result = await research.refresh(sources, exec.signal, input.routes)
        try {
          if (intel.identity !== ctx.get('model-intel')?.identity) throw new Error('model-intel service changed during research')
          await intel.refreshResearchSidecar()
          return {
            sessionId: result.sessionId, fetchedAt: result.fetchedAt, entries: result.entries.length,
            loaded: true, manualOverrides: intel.countManualOverrides(result.entries),
          }
        } catch (error: unknown) {
          ctx.logger.warn(`model-intel: research was saved but could not be loaded: ${String(error)}`)
          return { sessionId: result.sessionId, fetchedAt: result.fetchedAt, entries: result.entries.length, loaded: false }
        }
      } finally {
        delete active.owner
      }
    },
  }))
}
