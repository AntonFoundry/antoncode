import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import LlmRuntime, { createUserMessage, LlmAdapter, LlmError, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as retry from '../src/index.ts'

class Adapter extends LlmAdapter {
  readonly requests: string[] = []
  constructor(private readonly failureCode = 'QUOTA') { super() }
  override providerRetryPolicy() { return resolveRetryPolicy({ mode: 'normal', maxRetries: 0 }, 'test') }
  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model, defaultMaxTokens: 1024, context: { contextWindow: 100_000 } })
  }
  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options.provider)
    if (options.provider === 'alpha') throw new LlmError('provider unavailable', this.failureCode)
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: 'backup' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'backup' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

describe('child failover checkpoint deadlines', () => {
  it('records exhaustion if the deadline passes during same-route backoff', async () => {
    vi.useFakeTimers()
    const ctx = new Context()
    try {
      await ctx.plugin(LlmRuntime)
      await ctx.plugin(SessionStore)
      await ctx.plugin(SessionProjectionRegistry)
      await ctx.plugin(SystemPrompt)
      await ctx.plugin(ToolRuntime)
      await ctx.plugin(NativeToolExecutor)
      await ctx.plugin(AgentRegistry)
      const adapter = new Adapter('SERVER')
      ctx.llm.registerAdapter(['alpha', 'beta'], adapter)
      await ctx.plugin(retry, { failover: {
        enabled: true,
        chains: [{ primary: { provider: 'alpha', model: 'primary' }, fallbacks: [{ provider: 'beta', model: 'backup' }] }],
        sameRouteRetries: 1, retryDelayMs: 10, maxElapsedMs: 100,
      } })
      await ctx.plugin(AgentLoop, { agents: [] })
      const checkpoint = Promise.withResolvers<undefined>()
      ctx.on('session/flush', () => { checkpoint.resolve(undefined) })
      const { agent } = await ctx.agents.create({
        sessionId: SessionId('failover-backoff-deadline'),
        meta: { origin: 'subagent', delegationDepth: 1 },
        agentOptions: { provider: 'alpha', model: 'primary' },
      })
      const idle = agent.whenIdle()
      agent.followup(createUserMessage({ content: [{ type: 'text', text: 'work' }], source: { kind: 'user' } }))
      await checkpoint.promise
      await vi.advanceTimersByTimeAsync(0)
      vi.setSystemTime(Date.now() + 200)
      await vi.runAllTimersAsync()
      await idle
      expect(adapter.requests).toEqual(['alpha'])
      expect(agent.session.snapshotEvents().filter(event => event.type === 'llm/failover-exhausted')).toHaveLength(1)
    } finally {
      await ctx.fiber.dispose()
      vi.useRealTimers()
    }
  })

  it('does not dispatch the target after the switch checkpoint exceeds the budget', async () => {
    vi.useFakeTimers()
    const ctx = new Context()
    try {
      await ctx.plugin(LlmRuntime)
      await ctx.plugin(SessionStore)
      await ctx.plugin(SessionProjectionRegistry)
      await ctx.plugin(SystemPrompt)
      await ctx.plugin(ToolRuntime)
      await ctx.plugin(NativeToolExecutor)
      await ctx.plugin(AgentRegistry)
      const adapter = new Adapter()
      ctx.llm.registerAdapter(['alpha', 'beta'], adapter)
      await ctx.plugin(retry, { failover: {
        enabled: true,
        chains: [{ primary: { provider: 'alpha', model: 'primary' }, fallbacks: [{ provider: 'beta', model: 'backup' }] }],
        sameRouteRetries: 0, maxElapsedMs: 100,
      } })
      await ctx.plugin(AgentLoop, { agents: [] })
      let flushes = 0
      ctx.on('session/flush', () => {
        if (++flushes === 2) vi.setSystemTime(Date.now() + 200)
      })
      const { agent } = await ctx.agents.create({
        sessionId: SessionId('failover-checkpoint-deadline'),
        meta: { origin: 'subagent', delegationDepth: 1 },
        agentOptions: { provider: 'alpha', model: 'primary' },
      })
      const idle = agent.whenIdle()
      agent.followup(createUserMessage({ content: [{ type: 'text', text: 'work' }], source: { kind: 'user' } }))
      await idle
      expect(adapter.requests).toEqual(['alpha'])
      expect(agent.session.snapshotEvents().filter(event => event.type === 'llm/failover-exhausted')).toHaveLength(1)
    } finally {
      await ctx.fiber.dispose()
      vi.useRealTimers()
    }
  })
})
