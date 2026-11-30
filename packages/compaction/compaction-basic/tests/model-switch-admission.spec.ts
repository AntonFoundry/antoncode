/** Model selection and context pressure through the real AgentLoop. */
import { Context } from '@deepseek-ai/cordis'
import { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import BasicCompaction from '@deepseek-ai/dsh-compaction-basic'
import { expect, it } from 'vitest'

class SwitchingAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []

  constructor(private readonly destinationWindow: number) {
    super()
  }

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({
      provider, id: model, name: model,
      context: { contextWindow: provider === 'previous' ? 100_000 : this.destinationWindow },
    })
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    if (options.provider === 'previous'
      && this.requests.filter(request => request.provider === 'previous').length > 1) {
      yield {
        type: 'finish',
        reason: { kind: 'error', failure: { code: 'RATE_LIMIT', message: 'Previous provider quota exhausted.' } },
      }
      return
    }
    const text = options.purpose === 'compaction' ? 'Shared evidence remains available.' : 'Continue the existing task.'
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

it.each([100_000, 2_048])(
  'continues after a rate-limited provider with a destination window of %i',
  async (destinationWindow) => {
    const ctx = new Context()
    try {
      await mountAgentLoopTestDependencies(ctx)
      await ctx.plugin(TokenMeter)
      const adapter = new SwitchingAdapter(destinationWindow)
      ctx.llm.registerAdapter(['previous', 'destination'], adapter)
      await ctx.plugin(BasicCompaction, {
        thresholdRatio: 0.5, headroomTokens: 0, retainTokens: 0, maxTokens: 32,
      })
      const harness = await mountAgentLoopTestHarness(ctx)
      const agent = await harness.create(
        SessionId(`model-switch-${destinationWindow}`),
        { provider: 'previous', model: 'previous' },
        { cwd: process.cwd() },
      )
      const evidence = 'Shared evidence for the existing task. '.repeat(400)
      for (const text of [evidence, 'Continue the existing task.']) {
        agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
        await agent.whenIdle()
      }
      expect(agent.session.snapshotEvents().findLast(event => event.type === 'turn/end')?.data.reason.kind).toBe('error')
      const before = agent.session.snapshotEvents()

      agent.model.select({ provider: 'destination', model: 'destination' })
      agent.followup(createUserMessage({
        content: [{ type: 'text', text: 'Continue on the selected provider.' }], source: { kind: 'user' },
      }))
      await agent.whenIdle()

      const events = agent.session.snapshotEvents()
      expect(events.slice(0, before.length)).toEqual(before)
      expect(events.findLast(event => event.type === 'turn/end')?.data.reason.kind).toBe('completed')
      expect(agent.session.requestHeader()?.config).toMatchObject({ provider: 'destination', model: 'destination' })
      expect(adapter.requests.filter(request => request.provider === 'previous')).toHaveLength(2)
      const destination = adapter.requests.filter(request => request.provider === 'destination')
      expect(destination.at(-1)?.purpose).not.toBe('compaction')
      if (destinationWindow === 100_000) {
        expect(destination).toHaveLength(1)
        expect(destination[0]?.messages.some(message => message.content.some(
          block => block.type === 'text' && block.text === evidence,
        ))).toBe(true)
        expect(events.some(event => event.type === 'compaction/start')).toBe(false)
      } else {
        expect(destination.filter(request => request.purpose === 'compaction')).toHaveLength(1)
        expect(events.find(event => event.type === 'compaction/summary')?.data)
          .toMatchObject({ provider: 'destination', model: 'destination' })
      }
    } finally {
      await ctx.fiber.dispose()
    }
  },
)
