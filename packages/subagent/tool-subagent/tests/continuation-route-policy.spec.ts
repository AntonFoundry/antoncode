import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionQueryEngine from '@deepseek-ai/dsh-session-query'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import * as SubagentSpawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import { textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { liveConfig } from '../../../settings/settings/tests/live-config.ts'
import SubagentModelSelectionConfig from '../src/model-selection-settings.ts'

const roots: string[] = []
const contexts: Context[] = []
const releases: Array<() => void> = []
const signal = new AbortController().signal
const approved = [{ provider: 'mock', model: 'mock' }]
const other = [{ provider: 'mock', model: 'other' }]

class TestSessionQuery extends SessionQueryEngine {
  override searchSessions(): Promise<never> { return Promise.reject(new Error('search is not configured')) }
  override searchEvents(): Promise<never> { return Promise.reject(new Error('search is not configured')) }
}

class HeldAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  readonly gate = Promise.withResolvers<undefined>()
  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    await this.gate.promise
    for (const chunk of textResponse('done')) yield chunk
  }
}

afterEach(async () => {
  for (const release of releases.splice(0)) release()
  for (const ctx of contexts.splice(0).reverse()) await ctx.fiber.dispose()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  vi.restoreAllMocks()
})

async function setup(enabled = true, provider = 'spawn') {
  const root = mkdtempSync(join(tmpdir(), 'dsh-cont-policy-'))
  roots.push(root)
  const ctx = new Context()
  contexts.push(ctx)
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await ctx.plugin(JsonlPersistence, { root })
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(TestSessionQuery)
  await ctx.plugin(SubagentRuntime)
  await ctx.plugin(SubagentSpawn, { providerName: 'spawn' })
  const removeProvider = provider === 'spawn' ? undefined : ctx.subagents.registerProvider({
    name: provider,
    capabilities: { agentOptions: false, agentPreset: false, outputSchema: false, depthLimit: false },
    inheritsParentContext: false,
    prepareContinuable: () => Promise.resolve({}),
  })
  const adapter = new HeldAdapter()
  releases.push(() => { adapter.gate.resolve(undefined) })
  ctx.llm.registerAdapter(['mock'], adapter)
  const parent = await ctx.agentLoop.create(SessionId('policy-parent'), { provider: 'mock', model: 'mock' })
  ctx.on('agent/pre-step', async ({ agent }, next) => agent === parent ? { kind: 'reject' as const } : next())
  const settings = await liveConfig(ctx, SubagentModelSelectionConfig, { enabled, allowedModels: approved })
  const started = await ctx.subagents.startActivation({
    provider, label: 'child', delivery: 'parent', signal,
    request: { parent, prompt: [{ type: 'text', text: 'work' }] },
  })
  await vi.waitFor(() => { expect(adapter.requests).toHaveLength(1) })
  const child = ctx.agents.get(started.childId)
  if (child === undefined) throw new Error('child did not start')
  const send = (text: string) => ctx.subagents.sendMessage(parent, child.id, [{ type: 'text', text }], { signal })
  return { ctx, parent, child, adapter, settings, send, removeProvider }
}

async function makeCold(ctx: Context, childId: SessionId, adapter: HeldAdapter): Promise<void> {
  adapter.gate.resolve(undefined)
  await vi.waitFor(() => { expect(ctx.agents.get(childId)).toBeUndefined() }, { timeout: 5_000 })
}

async function storedTexts(ctx: Context, childId: SessionId): Promise<string[]> {
  const handle = await ctx.sessionPersistence.open(childId, 'read')
  try {
    return (await handle.read()).events.flatMap(event => event.type === 'user/message'
      ? event.data.content.flatMap(block => block.type === 'text' ? [block.text] : []) : [])
  } finally {
    await handle.close()
  }
}

describe('Settings authority on child continuations', () => {
  it('accepts approved routes and rejects revoked routes without admitting input', async () => {
    const { ctx, child, settings, send } = await setup()
    await expect(send('allowed')).resolves.toBeTypeOf('string')
    await settings.update({ allowedModels: other })
    const before = child.session.seq
    await expect(send('denied')).rejects.toThrow('not allowed')
    expect(child.session.seq).toBe(before)
    expect(ctx.agents.get(child.id)).toBe(child)
  })

  it('rejects a cold continuation after revocation and permits a later approved retry', async () => {
    const { ctx, child, adapter, settings, send } = await setup()
    await makeCold(ctx, child.id, adapter)
    const before = await storedTexts(ctx, child.id)
    await settings.update({ allowedModels: other })
    await expect(send('cold denied')).rejects.toThrow('not allowed')
    expect(ctx.agents.get(child.id)).toBeUndefined()
    expect(await storedTexts(ctx, child.id)).toEqual(before)
    await settings.update({ allowedModels: approved })
    await expect(send('cold approved')).resolves.toBeTypeOf('string')
    await vi.waitFor(() => { expect(adapter.requests).toHaveLength(2) }, { timeout: 5_000 })
    expect(adapter.requests[1]).toMatchObject({ provider: 'mock', model: 'mock' })
    await vi.waitFor(() => { expect(ctx.agents.get(child.id)).toBeUndefined() }, { timeout: 5_000 })
    expect(await storedTexts(ctx, child.id)).toContain('cold approved')
  })

  it('retains revocation across a held cold Session observation', async () => {
    const { ctx, child, adapter, settings, send } = await setup()
    await makeCold(ctx, child.id, adapter)
    const before = await storedTexts(ctx, child.id)
    const entered = Promise.withResolvers<undefined>()
    const proceed = Promise.withResolvers<undefined>()
    const observe = ctx.sessionQuery.observeSession.bind(ctx.sessionQuery)
    vi.spyOn(ctx.sessionQuery, 'observeSession').mockImplementation(async (...args) => {
      entered.resolve(undefined)
      await proceed.promise
      return observe(...args)
    })
    const delivery = send('cold revoked during observation')
    const denied = expect(delivery).rejects.toThrow('not allowed')
    try {
      await entered.promise
      await settings.update({ enabled: false })
      proceed.resolve(undefined)
      await denied
      expect(ctx.agents.get(child.id)).toBeUndefined()
      expect(await storedTexts(ctx, child.id)).toEqual(before)
    } finally {
      proceed.resolve(undefined)
      await Promise.allSettled([delivery])
    }
  })

  it('accepts an approved cold continuation after the original provider unloads', async () => {
    const { ctx, child, adapter, send, removeProvider } = await setup(true, 'retired')
    await makeCold(ctx, child.id, adapter)
    removeProvider?.()
    await expect(send('retired provider approved')).resolves.toBeTypeOf('string')
    await vi.waitFor(() => { expect(adapter.requests).toHaveLength(2) }, { timeout: 5_000 })
    expect(adapter.requests[1]).toMatchObject({ provider: 'mock', model: 'mock' })
    await vi.waitFor(() => { expect(ctx.agents.get(child.id)).toBeUndefined() }, { timeout: 5_000 })
    expect(await storedTexts(ctx, child.id)).toContain('retired provider approved')
  })

  it('retains no-policy behavior for an unlisted child route', async () => {
    const { child, send } = await setup(false)
    child.model.select({ provider: 'mock', model: 'unlisted' })
    await expect(send('legacy')).resolves.toBeTypeOf('string')
  })

  it('fails closed when the parent policy cannot be reconciled', async () => {
    const { parent, child, settings, send } = await setup()
    const append = vi.spyOn(parent.session, 'append').mockImplementation(() => { throw new Error('write failed') })
    vi.spyOn(parent.ctx.logger, 'warn').mockImplementation(() => undefined)
    await settings.update({ allowedModels: other })
    append.mockRestore()
    const before = child.session.seq
    await expect(send('unreconciled')).rejects.toThrow('authorization is not available')
    expect(child.session.seq).toBe(before)
  })

  it('denies a continuation when a later guard triggers a failed policy append', async () => {
    const { ctx, parent, child, settings, send } = await setup()
    const append = vi.spyOn(parent.session, 'append').mockImplementation(() => { throw new Error('write failed') })
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => undefined)
    const before = parent.session.seq
    let update: Promise<void> | undefined
    const remove = ctx.subagents.registerContinuationGuard(ctx, () => () => {
      update = settings.update({ allowedModels: other })
    })
    try {
      await expect(send('late policy failure')).rejects.toThrow('authorization')
      await update
      expect(warn).toHaveBeenCalled()
      expect(parent.session.seq).toBe(before)
      expect(child.session.snapshotEvents().some(event => event.type === 'user/message'
        && event.data.content.some(block => block.type === 'text' && block.text === 'late policy failure'))).toBe(false)
    } finally {
      remove()
      append.mockRestore()
    }
  })

  it('rechecks a revoked route after asynchronous image capability lookup', async () => {
    const { ctx, parent, child, settings } = await setup()
    const entered = Promise.withResolvers<undefined>()
    const proceed = Promise.withResolvers<LlmResolvedModelInfo>()
    vi.spyOn(ctx.llm, 'resolveModelInfo').mockImplementation(() => {
      entered.resolve(undefined)
      return proceed.promise
    })
    const delivery = ctx.subagents.sendMessage(parent, child.id, [{
      type: 'image', attachment: { attachmentId: 'att-1' as never, mediaType: 'image/png', bytes: 1, width: 1, height: 1 },
    }], { signal })
    try {
      await entered.promise
      await settings.update({ allowedModels: other })
      const before = child.session.seq
      proceed.resolve({ provider: 'mock', id: 'mock', name: 'mock', inputModalities: ['text', 'image'] })
      await expect(delivery).rejects.toThrow('not allowed')
      expect(child.session.seq).toBe(before)
    } finally {
      proceed.resolve({ provider: 'mock', id: 'mock', name: 'mock', inputModalities: ['text', 'image'] })
      await Promise.allSettled([delivery])
    }
  })
})
