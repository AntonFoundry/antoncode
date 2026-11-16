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

async function setup(enabled = true) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-cont-policy-'))
  roots.push(root)
  const ctx = new Context()
  contexts.push(ctx)
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await ctx.plugin(JsonlPersistence, { root })
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(SubagentRuntime)
  await ctx.plugin(SubagentSpawn, { providerName: 'spawn' })
  const adapter = new HeldAdapter()
  releases.push(() => { adapter.gate.resolve(undefined) })
  ctx.llm.registerAdapter(['mock'], adapter)
  const parent = await ctx.agentLoop.create(SessionId('policy-parent'), { provider: 'mock', model: 'mock' })
  ctx.on('agent/pre-step', async ({ agent }, next) => agent === parent ? { kind: 'reject' as const } : next())
  const settings = await liveConfig(ctx, SubagentModelSelectionConfig, { enabled, allowedModels: approved })
  const started = await ctx.subagents.startActivation({
    provider: 'spawn', label: 'child', delivery: 'parent', signal,
    request: { parent, prompt: [{ type: 'text', text: 'work' }] },
  })
  await vi.waitFor(() => { expect(adapter.requests).toHaveLength(1) })
  const child = ctx.agents.get(started.childId)
  if (child === undefined) throw new Error('child did not start')
  const send = (text: string) => ctx.subagents.sendMessage(parent, child.id, [{ type: 'text', text }], { signal })
  return { ctx, parent, child, adapter, settings, send }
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
