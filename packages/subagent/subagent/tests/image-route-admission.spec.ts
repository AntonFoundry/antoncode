import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { AgentRouteDeniedError } from '@deepseek-ai/dsh-agent'
import AttachmentStore from '@deepseek-ai/dsh-attachment'
import { AttachmentId, type ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { brandString } from '@deepseek-ai/dsh-brand'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as SubagentSpawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import SubagentRuntime from '../src/index.ts'
import type { SubagentPromptRequestId } from '../src/control-types.ts'

const contexts: Context[] = []
const releases: Array<() => void> = []
const signal = new AbortController().signal
const imageAttachment: ImageAttachmentRef = {
  attachmentId: AttachmentId('att-1'),
  mediaType: 'image/png',
  bytes: 1,
  width: 1,
  height: 1,
}
const image = { type: 'image' as const, attachment: imageAttachment }

class HeldAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  readonly gate = Promise.withResolvers<undefined>()
  async * stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    await this.gate.promise
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

afterEach(async () => {
  for (const release of releases.splice(0)) release()
  for (const ctx of contexts.splice(0).reverse()) await ctx.fiber.dispose()
  vi.restoreAllMocks()
})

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
  const parent = await ctx.agentLoop.create(SessionId('image-parent'), { provider: 'mock', model: 'first' })
  const started = await ctx.subagents.startActivation({
    provider: 'spawn', label: 'image child', delivery: 'caller', signal,
    request: { parent, prompt: [{ type: 'text', text: 'work' }] },
  })
  await vi.waitFor(() => { expect(adapter.requests).toHaveLength(1) })
  const child = ctx.agents.get(started.childId)
  if (child === undefined) throw new Error('child did not start')
  const send = () => ctx.subagents.sendMessage(parent, child.id, [image], { signal })
  return { ctx, parent, child, send }
}

const imageModel = (model: string): LlmResolvedModelInfo => ({
  provider: 'mock', id: model, name: model, inputModalities: ['text', 'image'],
})

describe('image route admission', () => {
  it('rejects an unapproved route before requesting image capability', async () => {
    const { ctx, child, send } = await setup()
    const metadata = vi.spyOn(ctx.llm, 'resolveModelInfo')
    ctx.agents.registerRequestRouteGuard(ctx, agent => () => {
      if (agent === child) throw new AgentRouteDeniedError('route denied')
    })
    const before = child.session.seq
    await expect(send()).rejects.toThrow('route denied')
    expect(metadata).not.toHaveBeenCalled()
    expect(child.session.seq).toBe(before)
    expect(ctx.agents.get(child.id)).toBe(child)
  })

  it('checks the currently selected route and rejects a change during lookup', async () => {
    const { ctx, child, send } = await setup()
    child.model.select({ provider: 'mock', model: 'second' })
    const entered = Promise.withResolvers<undefined>()
    const proceed = Promise.withResolvers<LlmResolvedModelInfo>()
    const metadata = vi.spyOn(ctx.llm, 'resolveModelInfo').mockImplementation(() => {
      entered.resolve(undefined)
      return proceed.promise
    })
    const pending = send()
    try {
      await entered.promise
      expect(metadata).toHaveBeenCalledWith('mock', 'second', signal)
      child.model.select({ provider: 'mock', model: 'first' })
      proceed.resolve(imageModel('second'))
      await expect(pending).rejects.toMatchObject({ code: 'MODEL_CHANGED' })
      expect(child.inbox.nextTurn.some(message => message.content.some(block => block.type === 'image'))).toBe(false)
    } finally {
      proceed.resolve(imageModel('second'))
      await Promise.allSettled([pending])
    }
  })

  it('rechecks the selected route at acceptance after the metadata await', async () => {
    const { ctx, child, send } = await setup()
    const metadata = vi.spyOn(ctx.llm, 'resolveModelInfo').mockResolvedValue(imageModel('first'))
    let checks = 0
    const remove = ctx.agents.registerRequestRouteGuard(ctx, agent => () => {
      if (agent !== child || ++checks !== 2) return
      queueMicrotask(() => { child.model.select({ provider: 'mock', model: 'second' }) })
    })
    try {
      await expect(send()).rejects.toMatchObject({ code: 'MODEL_CHANGED' })
      expect(metadata).toHaveBeenCalledTimes(1)
      expect(child.inbox.nextTurn.some(message => message.content.some(block => block.type === 'image'))).toBe(false)
    } finally { remove() }
  })

  it('retains a removed guard through the final image acceptance check', async () => {
    const { ctx, child, send } = await setup()
    const metadata = vi.spyOn(ctx.llm, 'resolveModelInfo').mockResolvedValue(imageModel('first'))
    let checks = 0
    let remove = () => {}
    remove = ctx.agents.registerRequestRouteGuard(ctx, agent => () => {
      if (agent !== child || ++checks !== 2) return
      queueMicrotask(remove)
    })
    try {
      await expect(send()).rejects.toThrow('policy was removed')
      expect(metadata).toHaveBeenCalledTimes(1)
      expect(child.inbox.nextTurn.some(message => message.content.some(block => block.type === 'image'))).toBe(false)
    } finally { remove() }
  })

  it('reports a real image route change through the prompt remote without delivering the image', async () => {
    const { ctx, parent, child } = await setup()
    const saveImages = vi.fn(async () => [imageAttachment])
    ctx.provide('attachments', Object.setPrototypeOf({ saveImages }, AttachmentStore.prototype) as never)
    const entered = Promise.withResolvers<undefined>()
    const proceed = Promise.withResolvers<LlmResolvedModelInfo>()
    const metadata = vi.spyOn(ctx.llm, 'resolveModelInfo').mockImplementation(() => {
      entered.resolve(undefined)
      return proceed.promise
    })
    const pending = ctx.subagents.prompt({
      requestId: brandString<SubagentPromptRequestId>('image-request'),
      parentSessionId: parent.id, childSessionId: child.id,
      mode: 'continuable', delivery: 'queue',
      content: [{ type: 'image', mediaType: 'image/png', data: 'aGk=' }],
    }, signal)
    try {
      await entered.promise
      child.model.select({ provider: 'mock', model: 'second' })
      proceed.resolve(imageModel('first'))
      await expect(pending).rejects.toMatchObject({
        code: 'subagent/delivery-unavailable',
        message: 'child model changed during image capability lookup; retry the message',
        details: { childSessionId: child.id },
      })
      expect(saveImages).toHaveBeenCalledTimes(1)
      expect(metadata).toHaveBeenCalledWith('mock', 'first', signal)
      expect(child.inbox.nextTurn.some(message => message.content.some(block => block.type === 'image'))).toBe(false)
    } finally {
      proceed.resolve(imageModel('first'))
      await Promise.allSettled([pending])
    }
  })

  it('accepts supported image input without a route policy', async () => {
    const { ctx, child, send } = await setup()
    const metadata = vi.spyOn(ctx.llm, 'resolveModelInfo').mockResolvedValue(imageModel('first'))
    await expect(send()).resolves.toBeTypeOf('string')
    expect(metadata).toHaveBeenCalledWith('mock', 'first', signal)
    expect(child.session.snapshotEvents().some(event => event.type === 'agent/inbox/spliced'
      && event.data.inserted.some(message => message.content.some(block => block.type === 'image')))).toBe(true)
  })
})
