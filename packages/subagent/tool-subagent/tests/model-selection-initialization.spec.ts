/** Agent publication waits for the policy owner while its projection activates. */
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { SessionId } from '@deepseek-ai/dsh-session'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import SubagentModelSelectionConfig from '../src/model-selection-settings.ts'

const ALLOWED_MODELS = [{ provider: 'alpha', model: 'fast-model' }]

async function setup(delayed: 'policy' | 'revision' = 'policy') {
  const ctx = new Context()
  const entered = Promise.withResolvers<undefined>()
  const release = Promise.withResolvers<undefined>()
  onTestFinished(async () => {
    release.resolve(undefined)
    await ctx.fiber.dispose()
  })
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  await ctx.plugin(AgentLoop, { agents: [] })
  const register = ctx.sessionProjections.register.bind(ctx.sessionProjections)
  const key = delayed === 'policy' ? 'subagentModelSelectionPolicy' : 'subagentApprovedRouteRevision'
  const spy = vi.spyOn(ctx.sessionProjections, 'register').mockImplementation(async (definition) => {
    const handle = await register(definition)
    if (definition.key === key) {
      entered.resolve(undefined)
      await release.promise
    }
    return handle
  })
  onTestFinished(() => { spy.mockRestore() })
  const announcing = Promise.withResolvers<undefined>()
  ctx.on('agent/created', () => { announcing.resolve(undefined) }, { prepend: true })
  const fiber = ctx.plugin(SubagentModelSelectionConfig, { enabled: true, allowedModels: ALLOWED_MODELS })
  await entered.promise
  return { ctx, fiber, release, announcing: announcing.promise }
}

describe('SubagentModelSelectionConfig activation', () => {
  it('installs admission before publishing a parent whose policy registration was delayed', async () => {
    const { ctx, fiber, release } = await setup()
    await ctx.plugin(SubagentRuntime)
    const creation = ctx.agents.create({ sessionId: SessionId('delayed-policy-parent') })
    release.resolve(undefined)
    await fiber
    const { agent: parent } = await creation
    const start = vi.fn()
    ctx.subagents.registerProvider({
      name: 'opaque', inheritsParentContext: false,
      capabilities: { agentOptions: false, agentPreset: false, outputSchema: false, depthLimit: false },
      start,
    })
    await expect(ctx.subagents.startActivation({
      provider: 'opaque', label: 'opaque task', delivery: 'caller',
      signal: new AbortController().signal,
      request: { parent, prompt: [{ type: 'text', text: 'task' }] },
    })).rejects.toThrow('does not expose an effective provider and model')
    expect(start).not.toHaveBeenCalled()
  })

  it('creates Agents without subagents and enforces policy after runtime mount and remount', async () => {
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
    await ctx.plugin(AgentLoop, { agents: [] })
    await ctx.plugin(SubagentModelSelectionConfig, { enabled: true, allowedModels: ALLOWED_MODELS })
    const { agent: parent } = await ctx.agents.create({ sessionId: SessionId('before-subagents') })
    for (let attempt = 0; attempt < 2; attempt++) {
      const runtime = await ctx.plugin(SubagentRuntime)
      const start = vi.fn()
      ctx.subagents.registerProvider({
        name: 'opaque', inheritsParentContext: false,
        capabilities: { agentOptions: false, agentPreset: false, outputSchema: false, depthLimit: false },
        start,
      })
      await expect(ctx.subagents.startActivation({
        provider: 'opaque', label: 'opaque task', delivery: 'caller',
        signal: new AbortController().signal,
        request: { parent, prompt: [{ type: 'text', text: 'task' }] },
      })).rejects.toThrow('does not expose an effective provider and model')
      expect(start).not.toHaveBeenCalled()
      await runtime.dispose()
    }
  })

  it.each(['policy', 'revision'] as const)('records the policy for an Agent announced while %s registration is pending', async (delayed) => {
    const { ctx, fiber, release, announcing } = await setup(delayed)
    const creation = ctx.agents.create({ sessionId: SessionId('during-policy-activation') })
    await announcing
    release.resolve(undefined)
    const { agent } = await creation
    await fiber

    expect(agent.session.snapshotEvents().filter(event => event.type === 'subagent/model-selection-policy'))
      .toMatchObject([{ data: { allowedModels: ALLOWED_MODELS } }])
  })

  it.each([
    ['policy', 'dispose'], ['policy', 'reject'], ['revision', 'dispose'], ['revision', 'reject'],
  ] as const)('rejects Agent publication when %s activation ends with %s', async (delayed, ending) => {
    const { ctx, fiber, release, announcing } = await setup(delayed)
    const id = SessionId('failed-policy-activation')
    const creation = ctx.agents.create({ sessionId: id })
    const rejected = expect(creation).rejects.toThrow()
    await announcing
    if (ending === 'dispose') {
      const disposal = fiber.dispose()
      release.resolve(undefined)
      await disposal
    } else {
      const failed = expect(Promise.resolve(fiber)).rejects.toThrow('registration failed')
      release.reject(new Error('registration failed'))
      await failed
    }
    await rejected

    expect(ctx.agents.get(id)).toBeUndefined()
    expect(ctx.sessions.get(id)).toBeUndefined()
  })
})
