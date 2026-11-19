import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as SubagentSpawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import SubagentRuntime from '../src/index.ts'
import type { SubagentActivationSpec, SubagentRun } from '../src/types.ts'

const contexts: Context[] = []
const releases: Array<() => void> = []
afterEach(async () => {
  for (const release of releases.splice(0)) release()
  for (const ctx of contexts.splice(0).reverse()) await ctx.fiber.dispose()
})

class HeldAdapter extends LlmAdapter {
  readonly gate = Promise.withResolvers<undefined>()
  async * stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    await this.gate.promise
    yield { type: 'finish', reason: { kind: 'completed' } }
  }
}

async function setup() {
  const ctx = new Context()
  contexts.push(ctx)
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await ctx.plugin(AgentLoop, { agents: [] })
  await ctx.plugin(SubagentRuntime)
  await ctx.plugin(SubagentSpawn, { providerName: 'spawn' })
  const adapter = new HeldAdapter()
  releases.push(() => { adapter.gate.resolve(undefined) })
  ctx.llm.registerAdapter(['mock'], adapter)
  const parent = await ctx.agentLoop.create(SessionId('private-admission-parent'), { provider: 'mock', model: 'first' })
  const spec = (provider = 'spawn'): SubagentActivationSpec => ({
    provider, label: 'test', delivery: 'caller', signal: new AbortController().signal,
    request: { parent, prompt: [{ type: 'text', text: 'work' }] },
  })
  return { ctx, parent, spec }
}

describe('invocation-private activation admission', () => {
  it('isolates concurrent restrictions and exposes the actual local child', async () => {
    const { ctx, spec } = await setup()
    let seenModel: string | undefined
    const denied = ctx.subagents.startActivation(spec(), (child) => {
      if (child !== undefined) throw new Error('private denial')
    })
    const allowed = ctx.subagents.startActivation(spec(), (child) => {
      if (child !== undefined) seenModel = child.model.current()?.model
    })
    await expect(denied).rejects.toThrow('private denial')
    const result = await allowed
    expect(seenModel).toBe('first')
    expect(ctx.agents.get(result.childId)).toBeDefined()
    await result.dispose()
  })

  it('rechecks a held local provider preparation before creating a child', async () => {
    const { ctx, parent, spec } = await setup()
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    ctx.subagents.registerProvider({ name: 'held', inheritsParentContext: false,
      capabilities: { agentOptions: true, agentPreset: true, outputSchema: true, depthLimit: true },
      async prepareContinuable() { entered.resolve(undefined); await release.promise; return {} },
    })
    let allowed = true
    const pending = ctx.subagents.startActivation(spec('held'), () => {
      if (!allowed) throw new Error('local admission revoked')
    })
    await entered.promise
    allowed = false
    release.resolve(undefined)
    await expect(pending).rejects.toThrow('local admission revoked')
    expect(ctx.agents.list().filter(agent => agent !== parent)).toEqual([])
  })

  it('runs each global check once before the private check at every cutoff', async () => {
    const { ctx, spec } = await setup()
    const calls: string[] = []
    ctx.subagents.registerActivationGuard(ctx, () => () => { calls.push('global') })
    const activation = await ctx.subagents.startActivation(spec(), () => { calls.push('private') })
    expect(calls).toHaveLength(12)
    for (let index = 0; index < calls.length; index += 2) {
      expect(calls.slice(index, index + 2)).toEqual(['global', 'private'])
    }
    await activation.dispose()
  })

  it('fails closed when the private check mutates global registration', async () => {
    const { ctx, spec } = await setup()
    let registered = false
    await expect(ctx.subagents.startActivation(spec(), () => {
      if (registered) return
      registered = true
      ctx.subagents.registerActivationGuard(ctx, () => () => {})
    })).rejects.toThrow('activation policy changed during evaluation')
  })

  it('rechecks after local Agent publication before admitting initial input', async () => {
    const { ctx, parent, spec } = await setup()
    let allowed = true
    ctx.on('agent/created', ({ agent }) => {
      if (agent !== parent) allowed = false
    })
    let observedInbox = false
    await expect(ctx.subagents.startActivation(spec(), (child) => {
      if (child !== undefined) observedInbox = child.inbox.nextTurn.length > 0
      if (!allowed) throw new Error('publication admission revoked')
    })).rejects.toThrow('publication admission revoked')
    expect(observedInbox).toBe(false)
    expect(ctx.agents.list().filter(agent => agent !== parent)).toEqual([])
  })

  it('runs the final private recheck at local inbox submission', async () => {
    const { ctx, parent, spec } = await setup()
    let childChecks = 0
    let observedInbox = false
    await expect(ctx.subagents.startActivation(spec(), (child) => {
      if (child === undefined) return
      observedInbox ||= child.inbox.nextTurn.length > 0
      if (++childChecks === 2) throw new Error('final local denial')
    })).rejects.toThrow('final local denial')
    expect(childChecks).toBe(2)
    expect(observedInbox).toBe(false)
    expect(ctx.agents.list().filter(agent => agent !== parent)).toEqual([])
  })

  it('checks cancellation after private admission before external handoff', async () => {
    const { ctx, spec } = await setup()
    const start = vi.fn(async (): Promise<SubagentRun> => ({
      id: SessionId('external-id'), result: Promise.resolve({ output: [], stopReason: 'completed' }),
      async dispose() {},
    }))
    ctx.subagents.registerProvider({ name: 'external', inheritsParentContext: false,
      capabilities: { agentOptions: false, agentPreset: false, outputSchema: false, depthLimit: false }, start })
    const controller = new AbortController()
    await expect(ctx.subagents.startActivation({ ...spec('external'), signal: controller.signal }, () => {
      controller.abort(new Error('cancelled by caller'))
    })).rejects.toThrow('cancelled by caller')
    expect(start).not.toHaveBeenCalled()
  })

  it('rechecks private authority after a registered guard changes it', async () => {
    const { ctx, spec } = await setup()
    let privateAllowed = true
    let calls = 0
    ctx.subagents.registerActivationGuard(ctx, () => () => {
      if (++calls === 2) privateAllowed = false
    })
    await expect(ctx.subagents.startActivation(spec(), () => {
      if (!privateAllowed) throw new Error('private authority revoked')
    })).rejects.toThrow('private authority revoked')
  })

  it('checks external admission immediately before backend handoff', async () => {
    const { ctx, spec } = await setup()
    const start = vi.fn(async (): Promise<SubagentRun> => ({
      id: SessionId('external-id'), result: Promise.resolve({ output: [], stopReason: 'completed' }),
      async dispose() {},
    }))
    ctx.subagents.registerProvider({ name: 'external', inheritsParentContext: false,
      capabilities: { agentOptions: false, agentPreset: false, outputSchema: false, depthLimit: false }, start })
    const entered = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const original = ctx.workingDirectory.ensure.bind(ctx.workingDirectory)
    vi.spyOn(ctx.workingDirectory, 'ensure').mockImplementation(async (...args) => {
      entered.resolve(undefined)
      await release.promise
      return original(...args)
    })
    let allowed = true
    const pending = ctx.subagents.startActivation(spec('external'), () => {
      if (!allowed) throw new Error('handoff denied')
    })
    await entered.promise
    allowed = false
    release.resolve(undefined)
    await expect(pending).rejects.toThrow('handoff denied')
    expect(start).not.toHaveBeenCalled()
  })
})
