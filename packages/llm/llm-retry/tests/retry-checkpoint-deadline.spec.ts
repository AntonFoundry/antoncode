import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import LlmRuntime, { createUserMessage, LlmAdapter, LlmError, resolveRetryPolicy } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import SessionStore, { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as retry from '../src/index.ts'

class Adapter extends LlmAdapter {
  requests = 0
  override providerRetryPolicy() {
    return resolveRetryPolicy({ mode: 'normal', maxRetries: 2, backoff: { initialDelayMs: 10, maxDelayMs: 10, jitterRatio: 0 } }, 'test')
  }
  async * stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests++
    throw new LlmError('busy', 'SERVER')
  }
}

describe('child retry checkpoint deadlines', () => {
  it('does not mark a retry started when the clock passes its deadline during backoff', async () => {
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
      ctx.llm.registerAdapter(['mock'], adapter)
      await ctx.plugin(retry, { failover: { maxElapsedMs: 100 } })
      await ctx.plugin(AgentLoop, { agents: [] })
      const checkpoint = Promise.withResolvers<undefined>()
      ctx.on('session/flush', () => { checkpoint.resolve(undefined) })
      const { agent } = await ctx.agents.create({
        sessionId: SessionId('retry-backoff-deadline'),
        meta: { origin: 'subagent', delegationDepth: 1 },
        agentOptions: { provider: 'mock', model: 'model' },
      })
      const idle = agent.whenIdle()
      agent.followup(createUserMessage({ content: [{ type: 'text', text: 'work' }], source: { kind: 'user' } }))
      await checkpoint.promise
      await vi.advanceTimersByTimeAsync(0)
      vi.setSystemTime(Date.now() + 200)
      await vi.runAllTimersAsync()
      await idle
      expect(adapter.requests).toBe(1)
      expect(agent.session.snapshotEvents().some(event => event.type === 'llm/retry-started')).toBe(false)
    } finally {
      await ctx.fiber.dispose()
      vi.useRealTimers()
    }
  })

  it('does not wait or mark a retry started when its checkpoint consumes the deadline', async () => {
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
      ctx.llm.registerAdapter(['mock'], adapter)
      await ctx.plugin(retry, { failover: { maxElapsedMs: 100 } })
      await ctx.plugin(AgentLoop, { agents: [] })
      ctx.on('session/flush', () => { vi.setSystemTime(Date.now() + 200) })
      const { agent } = await ctx.agents.create({
        sessionId: SessionId('retry-checkpoint-deadline'),
        meta: { origin: 'subagent', delegationDepth: 1 },
        agentOptions: { provider: 'mock', model: 'model' },
      })
      const idle = agent.whenIdle()
      agent.followup(createUserMessage({ content: [{ type: 'text', text: 'work' }], source: { kind: 'user' } }))
      await idle
      expect(adapter.requests).toBe(1)
      expect(agent.session.snapshotEvents().some(event => event.type === 'llm/retry-started')).toBe(false)
      expect(agent.session.snapshotEvents().at(-1)).toMatchObject({ type: 'turn/end', data: { reason: { kind: 'error' } } })
    } finally {
      await ctx.fiber.dispose()
      vi.useRealTimers()
    }
  })
})
