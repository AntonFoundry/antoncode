/** The orchestrator-only acknowledgement guidance reaches the orchestrator and never a child. */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { assembleContextFor } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SubagentRuntime, { ORCHESTRATOR_ENCOURAGEMENT_GUIDANCE, scrubOrchestratorGuidance } from '@deepseek-ai/dsh-subagent'
import * as SubagentFork from '@deepseek-ai/dsh-subagent-fork-in-process'
import * as SubagentSpawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import { renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import * as subagentTool from '@deepseek-ai/dsh-tool-subagent'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { mountWorkingDirectoryFixture } from '../../subagent/tests/working-directory-fixture.ts'
import { loadStoredSession } from '../../subagent/tests/persistence-helpers.ts'
import * as tool from '../src/index.ts'
import { parkParent } from './park-parent.ts'
import { TestSessionQuery } from './test-session-query.ts'

const SECTION = 'tool:subagent_fork:encouragement'
/** A distinctive phrase of the guidance, for scans of arbitrary serialized model input. */
const PHRASE = 'Acknowledge good delegated work'

const roots: string[] = []
const contexts: Context[] = []
afterEach(async () => {
  for (const ctx of contexts.splice(0).reverse()) await ctx.fiber.dispose()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

async function setup(adapter: MockAdapter, config: { encourageSubagents?: boolean } = {}) {
  const ctx = new Context()
  contexts.push(ctx)
  await mountAgentLoopTestDependencies(ctx)
  const root = mkdtempSync(join(tmpdir(), 'dsh-encouragement-'))
  roots.push(root)
  await ctx.plugin(JsonlSessionPersistence, { root })
  await ctx.plugin(TestSessionQuery)
  await ctx.plugin(AgentLoop, { agents: [] })
  await mountWorkingDirectoryFixture(ctx)
  await ctx.plugin(SubagentRuntime)
  await ctx.plugin(SubagentSpawn, { providerName: 'spawn' })
  await ctx.plugin(SubagentFork, { providerName: 'fork' })
  await ctx.plugin(tool)
  await ctx.plugin(subagentTool, { provider: 'fork', toolName: 'subagent_fork', ...config })
  ctx.llm.registerAdapter(['mock'], adapter)
  const parent = await ctx.agentLoop.create(SessionId('parent'), { provider: 'mock', model: 'mock' })
  return { ctx, parent }
}

async function guidanceFor(ctx: Context, agent: Parameters<typeof assembleContextFor>[0]): Promise<string | undefined> {
  const assembly = await ctx.systemPrompt.assemble(assembleContextFor(agent))
  const section = assembly.sections.find(candidate => candidate.name === SECTION)
  if (section === undefined || section.text === '') return undefined
  expect(renderPrompt(assembly)).toContain(section.text)
  return section.text
}

describe('orchestrator encouragement guidance', () => {
  it('is in the orchestrator prompt and absent from every delegated agent at any depth', async () => {
    const { ctx, parent } = await setup(new MockAdapter([]))
    expect(await guidanceFor(ctx, parent)).toBe(ORCHESTRATOR_ENCOURAGEMENT_GUIDANCE)
    for (const depth of [1, 2]) {
      const { agent } = await ctx.agents.create({
        sessionId: SessionId(`child-depth-${depth}`),
        meta: { delegationDepth: depth },
        agentOptions: { provider: 'mock', model: 'mock' },
      })
      const assembly = await ctx.systemPrompt.assemble(assembleContextFor(agent))
      expect(await guidanceFor(ctx, agent)).toBeUndefined()
      expect(renderPrompt(assembly)).not.toContain(PHRASE)
      const context = ctx.systemPrompt.refreshContext(assembly, assembleContextFor(agent))
      expect(JSON.stringify(context)).not.toContain(PHRASE)
    }
  })

  it('is omitted when encourageSubagents is false', async () => {
    const { ctx, parent } = await setup(new MockAdapter([]), { encourageSubagents: false })
    expect(await guidanceFor(ctx, parent)).toBeUndefined()
  })

  it('is omitted when the orchestrator cannot message its children', async () => {
    const { ctx, parent } = await setup(new MockAdapter([]))
    const restore = parent.ctx.tools.restrict({ deny: ['send_message'] })
    try {
      expect(await guidanceFor(ctx, parent)).toBeUndefined()
    } finally {
      restore()
    }
    expect(await guidanceFor(ctx, parent)).toBe(ORCHESTRATOR_ENCOURAGEMENT_GUIDANCE)
  })

  it('never reaches a forked child through the inherited history or its own requests', async () => {
    const adapter = new MockAdapter([
      { chunks: textResponse('parent done') },
      { chunks: textResponse('child done') },
    ])
    const { ctx, parent } = await setup(adapter)
    parent.followup(createUserMessage({ content: [{ type: 'text', text: 'parent work' }], source: { kind: 'user' } }))
    await parent.whenIdle()
    parkParent(ctx, parent)
    // Sanity: the orchestrator's own model request carried the guidance.
    expect(JSON.stringify(adapter.requests[0])).toContain(PHRASE)

    const started = await ctx.subagents.startActivation({
      delivery: 'parent',
      provider: 'fork',
      label: 'fork child',
      request: { prompt: [{ type: 'text', text: 'fork task' }], parent },
      signal: new AbortController().signal,
    })
    await vi.waitFor(() => { expect(adapter.requests).toHaveLength(2) })
    await vi.waitFor(() => { expect(ctx.agents.get(started.childId)).toBeUndefined() }, { timeout: 5_000 })

    // The child's model request, and every system node in its seeded log, omit it.
    expect(JSON.stringify(adapter.requests[1])).not.toContain(PHRASE)
    const child = await loadStoredSession(ctx.sessionPersistence, started.childId)
    expect(child.meta.isSeeded).toBe(true)
    const systemNodes = child.events.filter(event => event.type === 'system/message')
    expect(systemNodes.length).toBeGreaterThan(0)
    expect(JSON.stringify(systemNodes)).not.toContain(PHRASE)
  })
})

describe('scrubOrchestratorGuidance', () => {
  const system = (text: string, seq: number): SessionEvent => ({
    seq, type: 'system/message', at: 0,
    data: { turn: 1, step: 1, message: { role: 'system', content: [{ type: 'text', text }] } },
  }) as unknown as SessionEvent

  it('removes the guidance and its separator, leaving other text and events untouched', () => {
    const base = 'Base prompt.'
    const other = 'Later section.'
    const withGuidance = system(`${base}\n\n${ORCHESTRATOR_ENCOURAGEMENT_GUIDANCE}\n\n${other}`, 0)
    const trailing = system(`${base}\n\n${ORCHESTRATOR_ENCOURAGEMENT_GUIDANCE}`, 1)
    const clean = system(base, 2)
    const [a, b, c] = scrubOrchestratorGuidance([withGuidance, trailing, clean])
    expect(JSON.stringify(a)).toContain(`${base}\\n\\n${other}`)
    expect(JSON.stringify(a)).not.toContain(PHRASE)
    expect(JSON.stringify(b)).toContain(`"text":"${base}"`)
    expect(c).toBe(clean)
    // The input event is not mutated.
    expect(JSON.stringify(withGuidance)).toContain(PHRASE)
  })
})
