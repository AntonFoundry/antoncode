/** Assembled explicit-source research; only model responses and the user's approval answer are fixtures. */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import LlmRuntime, { createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { Session, SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import * as JsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import type {} from '@deepseek-ai/dsh-session-persistence'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import type { ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import ApprovalService from '@deepseek-ai/dsh-user-approval'
import ModelIntelService from '@deepseek-ai/dsh-model-intel'
import { MockAdapter, textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import SubagentModelSelectionConfig from '../src/model-selection-settings.ts'
import * as RefreshConsumer from '../src/model-intel-refresh.ts'

let context: Context | undefined
let root: string | undefined

afterEach(async () => {
  try {
    await context?.fiber.dispose()
  } finally {
    context = undefined
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
    if (root !== undefined) await rm(root, { recursive: true, force: true })
    root = undefined
  }
})

async function boot(options: { outcome?: 'allowed-once' | 'rejected'; defaultOff?: boolean } = {}) {
  root = await mkdtemp(join(tmpdir(), 'dsh-intel-refresh-loader-'))
  vi.stubEnv('DSH_HOME', root)
  const network = vi.fn(() => { throw new Error('network is forbidden in the research Loader fixture') })
  vi.stubGlobal('fetch', network)
  const source = {
    url: 'https://example.com/model-capabilities',
    fetchedAt: new Date(Date.now() - 1000).toISOString(),
    text: 'Explicit user-supplied document: the fixture research model scores 75 for coding.',
  }
  const route = { provider: 'fixture-research', model: 'research' }
  const caller = new MockAdapter([
    toolCallResponse('refresh-call', 'refresh_model_capabilities', { sources: [source] }),
    textResponse('The requested refresh is finished.'),
  ])
  const research = new MockAdapter([
    toolCallResponse('assessment', 'capability_research_submit', {
      entries: [{ ...route, coding: 75, sources: [source.url] }],
    }),
  ])
  const approve = vi.fn(() => Promise.resolve(options.outcome ?? 'allowed-once'))
  const results: ToolExecutionResult[] = []
  const fixture = {
    name: 'model-intel-refresh-fixture',
    inject: ['llm', 'approval', 'tools'],
    apply(ctx: Context) {
      ctx.llm.registerAdapter(['fixture-caller'], caller)
      ctx.llm.registerAdapter(['fixture-research'], research)
      ctx.on('approval/request', approve)
      ctx.on('tools/result', (exec, result) => {
        if (exec.name === 'refresh_model_capabilities') results.push(result)
      })
    },
  }
  const modules = new Map<string, unknown>([
    ['@deepseek-ai/dsh-llm', LlmRuntime],
    ['@deepseek-ai/dsh-session', SessionStore],
    ['@deepseek-ai/dsh-session-projection', SessionProjectionRegistry],
    ['@deepseek-ai/dsh-system-prompt', SystemPrompt],
    ['@deepseek-ai/dsh-tools', ToolRuntime],
    ['@deepseek-ai/dsh-tool-executor-native', NativeToolExecutor],
    ['@deepseek-ai/dsh-agent', AgentRegistry],
    ['@deepseek-ai/dsh-session-persistence-jsonl', JsonlPersistence],
    ['@deepseek-ai/dsh-agent-loop', AgentLoop],
    ['@deepseek-ai/dsh-user-approval', ApprovalService],
    ['@deepseek-ai/dsh-tool-subagent/model-selection-settings', SubagentModelSelectionConfig],
    ['@deepseek-ai/dsh-model-intel', ModelIntelService],
    ['@deepseek-ai/dsh-tool-subagent/model-intel-refresh', RefreshConsumer],
    ['model-intel-refresh-fixture', fixture],
  ])
  const configPath = join(root, 'cordis.yml')
  const composition = await readFile(new URL('./fixtures/model-intel-refresh/cordis.yml', import.meta.url), 'utf8')
  await writeFile(configPath, options.defaultOff
    ? composition.replace('    enabled: true # explicit research opt-in\n', '')
    : composition)
  const ctx = context = new Context()
  ctx.baseUrl = pathToFileURL(root).href + '/'
  await ctx.plugin(Loader)
  ctx.loader.builtins.include = Include
  // Source-plane aliases retain the public package/subpath names in the YAML without requiring built lib.
  for (const [specifier, plugin] of modules) ctx.loader.builtins[specifier] = plugin
  await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(configPath).href } })
  await ctx.loader.await()
  for (const entry of ctx.loader.entries()) await entry.fiber?.await()
  const intel = ctx.get('model-intel')
  if (intel === undefined) throw new Error('Loader did not activate model-intel')
  expect(intel.getDatasheet().entries).toEqual([])
  expect(research.requests).toHaveLength(0)
  return { ctx, root, caller, research, approve, results, source, route, intel, network }
}

async function runCaller(ctx: Context) {
  const handle = await ctx.agents.create({
    sessionId: SessionId('refresh-caller'),
    agentOptions: { provider: 'fixture-caller', model: 'caller' },
  })
  handle.agent.followup(createUserMessage({
    content: [{ type: 'text', text: 'Refresh the capability sheet using the explicitly supplied source and ask for approval.' }],
    source: { kind: 'user' },
  }))
  await handle.agent.whenIdle()
  expect(await ctx.sessions.flush(handle.agent.session)).toBe(true)
  return handle.agent
}

async function storedSession(ctx: Context, id: SessionId) {
  const reader = await ctx.sessionPersistence.open(id, 'read')
  try {
    const { events } = await reader.read()
    return Session.create(id, events, reader.header)
  } finally {
    await reader.close()
  }
}

function textOf(result: ToolExecutionResult): string {
  return result.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('')
}

describe('model capability refresh through a real cordis.yml Loader composition', () => {
  it('persists the approved explicit evidence in a separate research Session, saves the sidecar, and loads it', async () => {
    const f = await boot()
    const caller = await runCaller(f.ctx)
    expect(f.caller.requests).toHaveLength(2)
    expect(f.caller.requests[0]?.tools?.map(tool => tool.name)).toContain('refresh_model_capabilities')
    expect(f.approve).toHaveBeenCalledTimes(1)
    expect(f.research.requests).toHaveLength(1)
    const request = f.research.requests[0]!
    expect(request).toMatchObject({ ...f.route, maxTokens: 1000 })
    expect(request.tools?.map(tool => tool.name)).toEqual(['capability_research_submit'])
    expect(JSON.stringify(request.messages)).toContain(f.source.text)
    expect(JSON.stringify(request.messages)).toContain(f.source.url)

    const result = f.results[0]
    if (result === undefined || result.isError) throw new Error(`refresh failed: ${JSON.stringify(f.results)}`)
    expect(result.value).toMatchObject({ loaded: true, entries: 1, sessionId: request.sessionId })
    expect(textOf(result)).toContain('Research sidecar replaced and loaded')
    expect(textOf(result)).toContain('Previous research assessments not in this result were removed')
    expect(f.results).toHaveLength(1)
    const researchId = request.sessionId
    if (researchId === undefined) throw new Error('research request has no Session identity')
    expect(researchId).not.toBe(caller.id)
    // The research owner has already disposed its Agent; reopen the real durable log, not its live object.
    expect(f.ctx.agents.get(researchId)).toBeUndefined()
    const research = await storedSession(f.ctx, researchId)
    expect(JSON.stringify(research.deriveMessages())).toContain(f.source.text)
    expect(research.requestHeader()).toMatchObject({ config: { ...f.route, maxTokens: 1000 } })
    const sourceMessages = research.snapshotEvents().filter(event => event.type === 'user/message'
      && JSON.stringify(event.data).includes(f.source.text))
    expect(sourceMessages).toHaveLength(1)
    const submit = research.snapshotEvents().find(event => event.type === 'tool/call')
    expect(submit).toMatchObject({ data: { name: 'capability_research_submit' } })
    expect(research.snapshotEvents().find(event => event.type === 'tool/result')).toMatchObject({
      data: { message: { toolCallId: 'assessment' } },
    })
    const ended = research.snapshotEvents().findLast(event => event.type === 'turn/end')
    expect(ended).toMatchObject({ data: { reason: { kind: 'completed' } } })
    expect(ended!.seq).toBeGreaterThan(submit!.seq)

    const parent = await storedSession(f.ctx, caller.id)
    const events = parent.snapshotEvents()
    const call = events.find(event => event.type === 'tool/call')
    const asked = events.find(event => event.type === 'approval/asked')
    const decided = events.find(event => event.type === 'approval/decided')
    expect(call).toMatchObject({ data: { name: 'refresh_model_capabilities', arguments: JSON.stringify({ sources: [f.source] }) } })
    expect(asked).toMatchObject({ data: { callId: 'refresh-call' } })
    expect(asked?.data.reason).toContain(f.source.text)
    expect(asked?.data.reason).toContain('replaces the entire research sidecar')
    expect(decided).toMatchObject({ data: { outcome: 'allowed-once' } })
    expect(call!.seq).toBeLessThan(asked!.seq)
    expect(asked!.seq).toBeLessThan(decided!.seq)
    expect(JSON.stringify(parent.deriveMessages())).toContain('Research sidecar replaced and loaded')
    expect(JSON.stringify(f.caller.requests[1]?.messages)).toContain('Research sidecar replaced and loaded')

    const sidecar: unknown = JSON.parse(await readFile(join(f.root, 'model-intel-research.json'), 'utf8'))
    expect(sidecar).toMatchObject({
      version: 1, sessionId: researchId, researchRoute: f.route,
      sources: [{ url: f.source.url, fetchedAt: f.source.fetchedAt }],
      entries: [{ ...f.route, coding: 75, sources: [f.source.url] }],
    })
    expect(f.intel.getDatasheet()).toMatchObject({ entries: [{ ...f.route, coding: 75 }] })
    expect((await f.ctx.sessionPersistence.list()).map(stored => stored.header.id).sort()).toEqual([researchId, caller.id].sort())
    expect(f.network).not.toHaveBeenCalled()

    const refresh = [...f.ctx.loader.entries()].find(entry => entry.options.id === 'refresh')
    expect(refresh?.fiber).toBeDefined()
    await refresh?.fiber?.dispose()
    expect(f.ctx.tools.schemas().map(tool => tool.name)).not.toContain('refresh_model_capabilities')
  })

  it('records denial without calling the research model, creating its Session, or changing the sheet', async () => {
    const f = await boot({ outcome: 'rejected' })
    const caller = await runCaller(f.ctx)
    expect(f.approve).toHaveBeenCalledTimes(1)
    expect(f.research.requests).toHaveLength(0)
    expect(f.results).toHaveLength(1)
    expect(f.results[0]).toMatchObject({ isError: true })
    expect(textOf(f.results[0]!)).toContain('capability research was not approved (rejected)')
    const parent = await storedSession(f.ctx, caller.id)
    expect(parent.snapshotEvents().find(event => event.type === 'approval/decided')).toMatchObject({
      data: { outcome: 'rejected' },
    })
    expect(parent.snapshotEvents().find(event => event.type === 'tool/result')).toMatchObject({
      data: { message: { isError: true, toolCallId: 'refresh-call' } },
    })
    expect((await f.ctx.sessionPersistence.list()).map(stored => stored.header.id)).toEqual([caller.id])
    await expect(readFile(join(f.root, 'model-intel-research.json'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
    expect(f.intel.getDatasheet().entries).toEqual([])
    expect(f.network).not.toHaveBeenCalled()
  })

  it('leaves the consumer off when YAML omits enabled, with no model calls or durable research', async () => {
    const f = await boot({ defaultOff: true })
    expect(f.ctx.tools.schemas().map(tool => tool.name)).not.toContain('refresh_model_capabilities')
    expect(f.caller.requests).toHaveLength(0)
    expect(f.research.requests).toHaveLength(0)
    expect(f.approve).not.toHaveBeenCalled()
    expect(await f.ctx.sessionPersistence.list()).toEqual([])
    await expect(readFile(join(f.root, 'model-intel-research.json'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' })
    expect(f.network).not.toHaveBeenCalled()
  })
})
