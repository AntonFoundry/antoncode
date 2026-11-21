/** Model-facing discovery of LLM routes available to child Agents. */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type LlmRuntime from '@deepseek-ai/dsh-llm'
import type { LlmProviderInfo, LlmResolvedModelInfo } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-model-intel'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { parentAgentOptionsForDelegation } from '@deepseek-ai/dsh-subagent'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import type { AllowedModelRoute, ModelSelectionPolicy } from './model-selection.ts'
import { subagentModelSelectionPolicy } from './model-selection-state.ts'

interface ListSubagentModelsRequest {
  readonly provider?: string
  readonly model?: string
}

/** Resolve one registered provider with a model-correctable diagnostic. */
function registeredProvider(
  llm: LlmRuntime,
  policy: ModelSelectionPolicy,
  providerId: string,
): LlmProviderInfo {
  const providers = llm.listProviders()
  const provider = providers.find(candidate => candidate.id === providerId)
  if (provider !== undefined) return provider
  const available = providers
    .filter(candidate => policy.routes.some(route => route.provider === candidate.id))
    .map(candidate => candidate.id)
    .join(', ') || '(none)'
  throw new Error(`LLM provider "${providerId}" is not registered; available providers: ${available}`)
}

/** Render one advertised or resolved model. */
function modelLine(provider: string, model: { id: string; name: string; description?: string }): string {
  return `${provider}/${model.id} — ${model.name}${model.description === undefined ? '' : `: ${model.description}`}`
}

/** Render known metadata for the exact route, resolved from its adapter or live catalog. */
function modelCapabilities(model: LlmResolvedModelInfo): string {
  const lines: string[] = []
  const context = model.context?.contextWindow
  if (Number.isSafeInteger(context) && context !== undefined && context > 0) lines.push(`Context window: ${context} tokens`)
  const output = model.defaultMaxTokens
  if (Number.isSafeInteger(output) && output !== undefined && output > 0) lines.push(`Output token limit (resolved): ${output} tokens`)
  if (model.inputModalities !== undefined) {
    const modalities = ['text', 'image'].filter(value => model.inputModalities?.includes(value as 'text' | 'image'))
    lines.push(`Input modalities: ${modalities.join(', ') || '(none advertised)'}`)
  }
  return lines.length === 0 ? '' : `\nResolved model metadata:\n${lines.join('\n')}`
}

/** Render fresh measured scores ahead of advisory research for one exact route. */
function modelMeasured(ctx: Context, provider: string, model: string): string {
  const intel = ctx.get('model-intel')
  const record = intel?.measuredRecord(provider, model)
  if (record === undefined) return ''
  const scores = (['reasoning', 'coding', 'agentic', 'instruction'] as const).flatMap((axis) => {
    const score = record.axes[axis]
    if (score === undefined || score.samples <= 0) return []
    const margin = (score.interval[1] - score.interval[0]) / 2 * 100
    return [`${axis} ${(score.passRate * 100).toFixed(0)}% (±${margin.toFixed(0)}pp, n=${score.samples})`]
  })
  return `\nMeasured: ${scores.join(', ') || 'no scores'} (${record.measuredAt.slice(0, 10)}; ${record.taskSetVersion})`
}

/** Render bounded advisory research for one authorized exact route. */
function modelResearch(ctx: Context, provider: string, model: string): string {
  const sheet = ctx.get('model-intel')?.getDatasheet()
  const entry = sheet?.entries.find(candidate => candidate.provider === provider && candidate.model === model)
  if (sheet === undefined || entry === undefined) return '\nResearch: unavailable; do not infer model strength from its name.'
  const scores = (['reasoning', 'coding', 'agentic', 'speed'] as const).flatMap((axis) => {
    const score = entry[axis]
    return typeof score === 'number' && Number.isFinite(score) && score >= 0 && score <= 100
      ? [`${axis} ${score}/100`]
      : []
  })
  const date = typeof sheet.fetchedAt === 'string' && Number.isFinite(Date.parse(sheet.fetchedAt))
    ? new Date(sheet.fetchedAt).toISOString() : 'unknown date'
  return `\nResearch: advisory, unverified estimates; updated ${date}: ${scores.join(', ') || 'no valid scores'}.`
}

/** Read current Session authorization, falling back only to the current parent route. */
function effectivePolicy(
  ctx: Context,
  policyHandle: ProjectionHandle<AllowedModelRoute[] | null>,
  agent: Agent,
): ModelSelectionPolicy & { selectionEnabled: boolean } {
  const authority = ctx.get('subagentModelSelection')
  const routes = authority === undefined
    ? subagentModelSelectionPolicy(policyHandle, agent.session)
    : authority.routesFor(agent)
  if (routes !== undefined) return { routes, selectionEnabled: true }
  const { provider, model } = parentAgentOptionsForDelegation(agent)
  if (provider === undefined || model === undefined) {
    throw new Error('cannot discover child LLM routes without a parent provider and model')
  }
  return { routes: [{ provider, model }], selectionEnabled: false }
}

/** Reject resolved metadata whose exact route is no longer authorized. */
function assertCurrentRoute(policy: ModelSelectionPolicy, provider: string, model: string): void {
  if (!policy.routes.some(route => route.provider === provider && route.model === model)) {
    throw new Error(`child LLM route "${provider}/${model}" is not allowed for this Session`)
  }
}

/**
 * Read the requested provider, allowed models, or exact-model efforts. Every authorized provider and model is
 * listed in authorization order; one without a registered adapter or catalog entry carries a reason instead of
 * being omitted, so output grows with the authorized route list only. Authorization is re-read after adapter
 * lookups; resolved metadata is emitted only while its exact route remains authorized.
 */
async function listSubagentModels(
  ctx: Context,
  policyHandle: ProjectionHandle<AllowedModelRoute[] | null>,
  request: ListSubagentModelsRequest,
  exec: ToolRunContext,
): Promise<string> {
  if (exec.agent === undefined) throw new Error('list_subagent_models requires a calling agent')
  const agent = exec.agent
  const policy = effectivePolicy(ctx, policyHandle, agent)
  const { selectionEnabled } = policy
  const { signal } = exec
  const llm = ctx.get('llm')
  if (llm === undefined) {
    throw new Error('cannot discover child LLM routes because the `llm` service is unavailable')
  }
  if (request.model !== undefined && request.provider === undefined) {
    throw new Error('`model` requires `provider`')
  }
  if (request.provider === undefined) {
    const registered = new Map(llm.listProviders().map(provider => [provider.id, provider]))
    return [...new Set(policy.routes.map(route => route.provider))].map((id) => {
      const provider = registered.get(id)
      return provider === undefined ? `${id} — unavailable: provider not configured` : `${id} — ${provider.name}`
    }).join('\n')
  }
  if (request.provider.length === 0) throw new Error('`provider` must be non-empty')
  const allowedRoutes = policy.routes.filter(route => route.provider === request.provider)
  const [firstRoute] = allowedRoutes
  if (firstRoute === undefined) {
    throw new Error(`LLM provider "${request.provider}" is not allowed for this Session`)
  }
  const provider = registeredProvider(llm, policy, request.provider)
  if (request.model === undefined) {
    if (!selectionEnabled) {
      const model = await llm.resolveModelInfo(provider.id, firstRoute.model, signal)
      signal.throwIfAborted()
      assertCurrentRoute(effectivePolicy(ctx, policyHandle, agent), provider.id, model.id)
      return modelLine(provider.id, model)
    }
    const advertised = new Map((await llm.listModels(provider.id)).map(model => [model.id, model]))
    signal.throwIfAborted()
    const currentRoutes = effectivePolicy(ctx, policyHandle, agent).routes.filter(route => route.provider === provider.id)
    if (currentRoutes.length === 0) {
      throw new Error(`LLM provider "${provider.id}" is not allowed for this Session`)
    }
    return currentRoutes.map((route) => {
      const model = advertised.get(route.model)
      return model === undefined
        ? `${provider.id}/${route.model} — not advertised by the provider catalog; inspect it with \`provider\` + \`model\` before selecting`
        : modelLine(provider.id, model)
    }).join('\n')
  }
  if (request.model.length === 0) throw new Error('`model` must be non-empty')
  assertCurrentRoute(policy, provider.id, request.model)
  const model = await llm.resolveModelInfo(provider.id, request.model, signal)
  signal.throwIfAborted()
  assertCurrentRoute(effectivePolicy(ctx, policyHandle, agent), provider.id, model.id)
  const efforts = model.reasoning?.efforts.map(effort => (
    `${effort.id}${model.reasoning?.defaultEffort === effort.id ? ' (default)' : ''} — ${effort.name}`
    + (effort.description === undefined ? '' : `: ${effort.description}`)
  )).join('\n') || '(no advertised reasoning efforts)'
  return `${modelLine(provider.id, model)}${modelCapabilities(model)}${modelMeasured(ctx, provider.id, model.id)}${modelResearch(ctx, provider.id, model.id)}\nReasoning efforts:\n${efforts}`
}

/**
 * Register discovery of the calling Session’s authorized child models.
 * @param ctx - Context carrying the tool registry and LLM service.
 * @param policyHandle - retained reader for the Session’s authorized child routes.
 */
export function registerListSubagentModels(
  ctx: Context,
  policyHandle: ProjectionHandle<AllowedModelRoute[] | null>,
): void {
  ctx.tools.register(defineTool({
    name: 'list_subagent_models',
    description:
      'Inspect subagent models without changing the current Agent. No arguments: providers; '
      + '`provider`: allowed models; `provider` + `model`: advisory model research and supported reasoning efforts. '
      + 'Inspect options here before selecting a child provider and model; use returned ids for delegation.',
    parameters: {
      provider: {
        type: 'string',
        description: 'Registered LLM provider id.',
      },
      model: {
        type: 'string',
        description: 'Exact model id; requires provider.',
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, result) => [{ type: 'text', text: result }],
    },
    execute(args, exec) {
      return listSubagentModels(ctx, policyHandle, args, exec)
    },
  }))
}
