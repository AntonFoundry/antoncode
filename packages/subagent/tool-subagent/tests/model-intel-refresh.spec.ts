import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { ToolCallId } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolsService from '@deepseek-ai/dsh-tools'
import ApprovalService from '@deepseek-ai/dsh-user-approval'
import ModelIntelService from '@deepseek-ai/dsh-model-intel'
import * as JsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import { MockAdapter, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import SubagentModelSelectionConfig from '../src/model-selection-settings.ts'
import * as refresh from '../src/model-intel-refresh.ts'

const config = {
  enabled: true, provider: 'mock', model: 'research', timeoutMs: 10_000, maxSteps: 2,
  maxOutputTokens: 1000, maxInputBytes: 30_000, maxOutputBytes: 20_000,
  maxSources: 2, maxEntries: 3, maxSourceAgeHours: 24,
}
const source = { url: 'https://example.com/models', fetchedAt: new Date().toISOString(), text: 'private-example-source-text' }
const route = { provider: 'mock', model: 'research' }
const contexts: Context[] = []
const directories: string[] = []
const previousHome = process.env.DSH_HOME

afterEach(async () => {
  for (const ctx of contexts.splice(0).reverse()) await ctx.fiber.dispose()
  if (previousHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousHome
  for (const root of directories.splice(0)) await rm(root, { recursive: true, force: true })
  vi.restoreAllMocks()
})

async function setup(options: { approved?: boolean; outcome?: 'allowed-once' | 'rejected' | 'unavailable'; routes?: typeof route[]; assessed?: typeof route } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'intel-consumer-'))
  directories.push(root)
  process.env.DSH_HOME = root
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolsService)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(JsonlPersistence, { root: join(root, 'sessions'), compression: 'none' })
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(ApprovalService)
  await ctx.plugin(SubagentModelSelectionConfig, { enabled: options.approved !== false, allowedModels: options.routes ?? [route] })
  await ctx.plugin(ModelIntelService)
  const adapter = new MockAdapter([toolCallResponse('assessment', 'capability_research_submit', {
    entries: [{ ...options.assessed ?? route, coding: 75, sources: [source.url] }],
  })])
  ctx.llm.registerAdapter(['mock'], adapter)
  const fiber = await ctx.plugin(refresh, config)
  const { agent } = await ctx.agents.create({ sessionId: SessionId('research-caller') })
  agent.session.append('turn/start', { turn: 1 })
  const reasons: string[] = []
  const ask = vi.fn((request: { reason?: string }) => {
    reasons.push(request.reason ?? '')
    return Promise.resolve(options.outcome ?? 'allowed-once')
  })
  ctx.on('approval/request', ask)
  const call = (sources: unknown = [source], targets?: unknown) => executeToolFixture(ctx, {
    name: 'refresh_model_capabilities', callId: ToolCallId('refresh-test'),
    arguments: { sources, ...targets === undefined ? {} : { targets } }, agent, signal: new AbortController().signal,
  })
  return { root, ctx, agent, adapter, fiber, ask, reasons, call }
}

describe('approval-gated model capability refresh', () => {
  it('shows the complete source and saves loaded research after an automated allowed-once decision', async () => {
    const { root, ctx, adapter, reasons, call } = await setup()
    const definition = ctx.tools.definitions().find(tool => tool.name === 'refresh_model_capabilities')
    expect(definition?.description).toContain('an answerer may be automated')
    const warn = vi.spyOn(ctx.logger, 'warn')
    const result = await call()
    expect(result.isError).toBe(false)
    expect(warn.mock.calls, 'sidecar reload warnings').toEqual([])
    expect(JSON.stringify(result.content)).toContain('replaced and loaded')
    expect(JSON.stringify(result.content)).toContain('0 shadowed by manual entries')
    expect(adapter.requests).toHaveLength(1)
    expect(reasons).toHaveLength(1)
    expect(reasons[0]).toContain(source.text)
    expect(reasons[0]).toContain(source.url)
    expect(reasons[0]).toContain('replaces the entire research sidecar')
    expect(JSON.stringify(result.content)).toContain('Previous research assessments not in this result were removed')
    const audit = ctx.agents.list().find(agent => agent.id === 'research-caller')!.session.snapshotEvents()
      .filter(event => event.type === 'approval/asked')
    expect(JSON.stringify(audit)).toContain(source.text)
    expect(JSON.parse(await readFile(join(root, 'model-intel-research.json'), 'utf8'))).toMatchObject({ entries: [route] })
  })

  it('assesses only explicit approved targets from a larger list, independently of the researcher', async () => {
    const target = { provider: 'mock', model: 'target' }
    const other = { provider: 'mock', model: 'other' }
    const { root, adapter, reasons, call } = await setup({ routes: [route, target, other, { provider: 'mock', model: 'fourth' }], assessed: target })
    const previous = { version: 1, fetchedAt: source.fetchedAt, sessionId: 'previous-research', researchRoute: route,
      sources: [{ url: source.url, fetchedAt: source.fetchedAt }], entries: [{ ...other, coding: 90, sources: [source.url] }] }
    await writeFile(join(root, 'model-intel-research.json'), JSON.stringify(previous))
    const result = await call([source], [target])
    expect(result.isError, JSON.stringify(result.content)).toBe(false)
    expect(reasons[0]).toContain(JSON.stringify([target]))
    expect(reasons[0]).toContain('including outside the selected targets')
    expect(JSON.stringify(result.content)).toContain('Previous research assessments not in this result were removed')
    expect(JSON.parse(await readFile(join(root, 'model-intel-research.json'), 'utf8'))).toMatchObject({
      entries: [{ ...target, coding: 75, sources: [source.url] }],
    })
    const request = JSON.stringify(adapter.requests[0]?.messages)
    expect(request).toContain('target')
    expect(request).not.toContain('fourth')
    expect(request).not.toContain('"model":"research"')
  })

  it.each([
    { name: 'empty', targets: [] },
    { name: 'duplicate', targets: [route, route] },
    { name: 'unapproved', targets: [{ provider: 'mock', model: 'outside' }] },
    { name: 'too many', targets: [route, route, route, route] },
  ])('rejects $name target lists before approval', async ({ targets }) => {
    const { ask, adapter, call } = await setup()
    expect((await call([source], targets)).isError).toBe(true)
    expect(ask).not.toHaveBeenCalled()
    expect(adapter.requests).toHaveLength(0)
  })

  it('reports manually shadowed research without changing manual precedence', async () => {
    const { ctx, call } = await setup()
    const intel = ctx.get('model-intel')!
    intel.injectDatasheet({ fetchedAt: new Date().toISOString(), entries: [{ ...route, coding: 12 }] })
    const result = await call()
    expect(result.isError).toBe(false)
    expect(JSON.stringify(result.content)).toContain('1 shadowed by manual entries')
    expect(intel.getDatasheet().entries).toEqual([{ ...route, coding: 12 }])
  })

  it.each(['rejected', 'unavailable'] as const)('does not run on approval outcome %s', async (outcome) => {
    const { adapter, call } = await setup({ outcome })
    const result = await call()
    expect(result.isError).toBe(true)
    expect(adapter.requests).toHaveLength(0)
  })

  it('reports a saved sidecar without claiming it loaded when reload fails', async () => {
    const { root, ctx, call } = await setup()
    const intel = ctx.get('model-intel')
    if (intel === undefined) throw new Error('model-intel unavailable')
    vi.spyOn(intel, 'refreshResearchSidecar').mockRejectedValue(new Error('reader unavailable'))
    const result = await call()
    expect(result.isError).toBe(false)
    expect(JSON.stringify(result.content)).toContain('could not be loaded')
    expect(JSON.stringify(result.content)).toContain('Previous research assessments not in this result were removed')
    expect(await readFile(join(root, 'model-intel-research.json'), 'utf8')).toContain('"entries"')
  })

  it('rejects absent policy before prompting', async () => {
    const { adapter, ask, call } = await setup({ approved: false })
    expect((await call()).isError).toBe(true)
    expect(ask).not.toHaveBeenCalled()
    expect(adapter.requests).toHaveLength(0)
  })

  it('binds the approval decision to detached source content', async () => {
    const { adapter, ask, call, reasons } = await setup()
    const entered = Promise.withResolvers<undefined>()
    const proceed = Promise.withResolvers<'allowed-once'>()
    ask.mockImplementation((request) => {
      reasons.push(request.reason ?? '')
      entered.resolve(undefined)
      return proceed.promise
    })
    const input = [{ ...source }]
    const pending = call(input)
    await entered.promise
    input[0]!.text = 'changed-after-approval-ask'
    proceed.resolve('allowed-once')
    expect((await pending).isError).toBe(false)
    expect(JSON.stringify(adapter.requests[0]?.messages)).toContain(source.text)
    expect(JSON.stringify(adapter.requests[0]?.messages)).not.toContain('changed-after-approval-ask')
    expect(reasons[0]).toContain(source.url)
    expect(reasons[0]).toContain('SHA-256')
    expect(reasons[0]).toContain(source.text)
    expect(reasons[0]).not.toContain('changed-after-approval-ask')
  })

  it('binds target identities across the approval await', async () => {
    const target = { provider: 'mock', model: 'target' }
    const { adapter, ask, call, reasons } = await setup({ routes: [route, target], assessed: target })
    const entered = Promise.withResolvers<undefined>()
    const proceed = Promise.withResolvers<'allowed-once'>()
    ask.mockImplementation((request) => { reasons.push(request.reason ?? ''); entered.resolve(undefined); return proceed.promise })
    const targets = [{ ...target }]
    const pending = call([source], targets)
    await entered.promise
    targets[0]!.model = 'changed'
    proceed.resolve('allowed-once')
    expect((await pending).isError).toBe(false)
    expect(reasons[0]).toContain(JSON.stringify([target]))
    expect(JSON.stringify(adapter.requests[0]?.messages)).not.toContain('changed')
  })

  it('rejects a target revoked while approval is pending', async () => {
    const target = { provider: 'mock', model: 'target' }
    const { agent, adapter, ask, call } = await setup({ routes: [route, target], assessed: target })
    const entered = Promise.withResolvers<undefined>()
    const proceed = Promise.withResolvers<'allowed-once'>()
    ask.mockImplementation(() => { entered.resolve(undefined); return proceed.promise })
    const pending = call([source], [target])
    await entered.promise
    agent.session.append('subagent/model-selection-policy', { allowedModels: [route] })
    proceed.resolve('allowed-once')
    expect((await pending).isError).toBe(true)
    expect(adapter.requests).toHaveLength(0)
  })

  it('rejects approval details exceeding the complete display bound', async () => {
    const { adapter, ask, call } = await setup()
    const result = await call([{ ...source, text: 'x'.repeat(8192) }])
    expect(result.isError).toBe(true)
    expect(ask).not.toHaveBeenCalled()
    expect(adapter.requests).toHaveLength(0)
  })

  it('rechecks the Session policy after the approval decision', async () => {
    const { agent, adapter, ask, call } = await setup()
    const entered = Promise.withResolvers<undefined>()
    const proceed = Promise.withResolvers<'allowed-once'>()
    ask.mockImplementation(() => { entered.resolve(undefined); return proceed.promise })
    const pending = call()
    await entered.promise
    agent.session.append('subagent/model-selection-policy', { allowedModels: [] })
    proceed.resolve('allowed-once')
    expect((await pending).isError).toBe(true)
    expect(adapter.requests).toHaveLength(0)
  })

  it('rejects invalid sources before prompting and removes the tool on unload', async () => {
    const { ctx, fiber, ask, call } = await setup()
    expect((await call([{ ...source, url: 'http://localhost/' }])).isError).toBe(true)
    expect(ask).not.toHaveBeenCalled()
    await fiber.dispose()
    expect(ctx.tools.definitions().some(tool => tool.name === 'refresh_model_capabilities')).toBe(false)
  })
})
