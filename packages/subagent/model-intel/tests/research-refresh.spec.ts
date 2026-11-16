import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore from '@deepseek-ai/dsh-session'
import type { SessionId } from '@deepseek-ai/dsh-session'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolsService from '@deepseek-ai/dsh-tools'
import * as JsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MockAdapter, textResponse, toolCallResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import { CapabilityResearchRefresh, replaceResearchSidecar } from '../src/research-refresh.ts'
import { parseResearchEntries, prepareResearchInput, validateResearchLimits } from '../src/research-data.ts'
import type { ResearchLimits, ResearchSource } from '../src/research-data.ts'

const limits: ResearchLimits = {
  timeoutMs: 10_000, maxSteps: 2, maxOutputTokens: 1000, maxInputBytes: 30_000,
  maxOutputBytes: 20_000, maxSources: 2, maxEntries: 3, maxSourceAgeHours: 24,
}
const route = { provider: 'mock', model: 'research' }
const source = (): ResearchSource => ({ url: 'https://example.com/models', fetchedAt: new Date().toISOString(), text: 'Model research scores well at coding.' })
const result = { entries: [{ ...route, coding: 75, sources: ['https://example.com/models'] }] }
const dirs: string[] = []
const contexts: Context[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
  vi.unstubAllEnvs()
})

async function directory(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'capability-research-'))
  dirs.push(root)
  vi.stubEnv('DSH_HOME', root)
  return root
}

async function harness(adapter: MockAdapter): Promise<{ ctx: Context; root: string; research: CapabilityResearchRefresh }> {
  const root = await directory()
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolsService)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(JsonlPersistence, { root: join(root, 'sessions'), compression: 'none' })
  await ctx.plugin(AgentLoop, { agents: [] })
  ctx.llm.registerAdapter(['mock'], adapter)
  const research = new CapabilityResearchRefresh(ctx, {
    enabled: true, route, limits, approvedRoutes: () => [route],
  })
  return { ctx, root, research }
}

async function persisted(ctx: Context, id: SessionId): Promise<readonly string[]> {
  const handle = await ctx.sessionPersistence.open(id, 'read')
  try { return (await handle.read()).events.map(event => event.type) } finally { await handle.close() }
}

describe('explicit-source capability research', () => {
  it('persists admitted sources and header before the model and settles tools before atomic replacement', async () => {
    const adapter = new MockAdapter([toolCallResponse('submit', 'capability_research_submit', result)])
    const { ctx, root, research } = await harness(adapter)
    const flush = vi.spyOn(ctx.sessions, 'flush')
    const originalStream = adapter.stream.bind(adapter)
    adapter.stream = async function* (options) {
      expect(flush).toHaveBeenCalledTimes(3)
      const types = await persisted(ctx, options.sessionId!)
      expect(types).toContain('user/message')
      expect(types).toContain('request/header')
      expect(options.tools?.map(tool => tool.name)).toEqual(['capability_research_submit'])
      expect(JSON.stringify(options.messages)).toContain('Model research scores well at coding.')
      yield* originalStream(options)
    }
    const manual = join(root, 'model-intel.json')
    await writeFile(manual, 'manual data unchanged')
    const document = await research.refresh([source()])
    expect(document.entries).toEqual(result.entries)
    expect(JSON.parse(await readFile(join(root, 'model-intel-research.json'), 'utf8'))).toEqual(document)
    expect(await readFile(manual, 'utf8')).toBe('manual data unchanged')
    expect(await persisted(ctx, document.sessionId)).toEqual(expect.arrayContaining(['assistant/message', 'tool/call', 'tool/result', 'turn/end']))
    expect(ctx.agents.list()).toEqual([])
    expect(ctx.tools.definitions().map(tool => tool.name)).not.toContain('capability_research_submit')
    await research.close()
  })

  it('detaches explicit target routes before lock acquisition', async () => {
    const targetRoute = { provider: 'mock', model: 'target' }
    const adapter = new MockAdapter([toolCallResponse('submit', 'capability_research_submit', {
      entries: [{ ...targetRoute, coding: 80, sources: [source().url] }],
    })])
    const { ctx } = await harness(adapter)
    const research = new CapabilityResearchRefresh(ctx, {
      enabled: true, route, limits, approvedRoutes: () => [route, targetRoute],
    })
    const targets = [{ ...targetRoute }]
    const pending = research.refresh([source()], undefined, targets)
    targets[0]!.model = 'changed'
    expect((await pending).entries[0]?.model).toBe('target')
    expect(JSON.stringify(adapter.requests[0]?.messages)).not.toContain('changed')
  })

  it('delegates unrelated model requests while research verification is installed', async () => {
    const adapter = new MockAdapter([textResponse('unrelated'), toolCallResponse('submit', 'capability_research_submit', result)])
    const { ctx, research } = await harness(adapter)
    let checked = false
    ctx.on('agent/request-prepared', async () => {
      if (checked) return
      checked = true
      for await (const _chunk of ctx.llm.stream({ provider: route.provider, model: route.model, messages: [] })) {
        // Drain the unrelated request through the same middleware registrations.
      }
    })
    await research.refresh([source()])
    expect(adapter.requests).toHaveLength(2)
    expect(adapter.requests[0]?.sessionId).toBeUndefined()
    expect(adapter.requests[1]?.sessionId).toBeDefined()
  })

  it('starts no model when the admitted request durability barrier fails', async () => {
    const adapter = new MockAdapter([textResponse('must not run')])
    const { ctx, root, research } = await harness(adapter)
    const flush = ctx.sessions.flush.bind(ctx.sessions)
    let calls = 0
    vi.spyOn(ctx.sessions, 'flush').mockImplementation(async (session) => {
      if (++calls === 2) throw new Error('durability unavailable')
      return await flush(session)
    })
    await expect(research.refresh([source()])).rejects.toThrow('Capability research failed')
    expect(adapter.requests).toEqual([])
    expect(ctx.agents.list()).toEqual([])
    expect(await readdir(root)).not.toContain('model-intel-research.json')
  })

  it.each([2, 3])('starts no model when approval is revoked during request flush %s', async (barrier) => {
    const adapter = new MockAdapter([textResponse('must not run')])
    const { ctx, root } = await harness(adapter)
    let approved = true
    const research = new CapabilityResearchRefresh(ctx, {
      enabled: true, route, limits,
      approvedRoutes: () => approved ? [route] : [],
    })
    const entered = Promise.withResolvers<undefined>()
    const released = Promise.withResolvers<undefined>()
    const flush = ctx.sessions.flush.bind(ctx.sessions)
    let calls = 0
    vi.spyOn(ctx.sessions, 'flush').mockImplementation(async (session) => {
      if (++calls === barrier) {
        entered.resolve(undefined)
        await released.promise
      }
      return await flush(session)
    })
    const target = join(root, 'model-intel-research.json')
    await writeFile(target, 'previous')
    const pending = research.refresh([source()])
    const rejected = expect(pending).rejects.toThrow('Capability research failed')
    try {
      await entered.promise
      approved = false
      expect(adapter.requests).toEqual([])
    } finally {
      released.resolve(undefined)
    }
    await rejected
    expect(adapter.requests).toEqual([])
    expect(ctx.agents.list()).toEqual([])
    expect(await readFile(target, 'utf8')).toBe('previous')
    expect((await readdir(root)).filter(name => name.endsWith('.tmp'))).toEqual([])
    await research.close()
  })

  it.each([2, 3])('rejects a target revoked during request flush %s', async (barrier) => {
    const adapter = new MockAdapter([textResponse('must not run')])
    const { ctx, root } = await harness(adapter)
    const targetRoute = { provider: 'mock', model: 'target' }
    let approved = true
    const research = new CapabilityResearchRefresh(ctx, {
      enabled: true, route, limits, approvedRoutes: () => approved ? [route, targetRoute] : [route],
    })
    const entered = Promise.withResolvers<undefined>()
    const released = Promise.withResolvers<undefined>()
    const flush = ctx.sessions.flush.bind(ctx.sessions)
    let calls = 0
    vi.spyOn(ctx.sessions, 'flush').mockImplementation(async (session) => {
      if (++calls === barrier) { entered.resolve(undefined); await released.promise }
      return await flush(session)
    })
    const pending = research.refresh([source()], undefined, [targetRoute])
    const rejected = expect(pending).rejects.toThrow('Capability research failed')
    try { await entered.promise; approved = false } finally { released.resolve(undefined) }
    await rejected
    expect(adapter.requests).toEqual([])
    expect(await readdir(root)).not.toContain('model-intel-research.json')
  })

  it('cancels and drains the active model on close, leaving the previous file unchanged', async () => {
    const adapter = new MockAdapter(['hang-slow'])
    const { ctx, root, research } = await harness(adapter)
    const started = Promise.withResolvers<undefined>()
    ctx.on('agent/assistant-stream', ({ frame }) => { if (frame.type === 'chunk') started.resolve(undefined) })
    await writeFile(join(root, 'model-intel-research.json'), 'previous')
    const pending = research.refresh([source()])
    const rejected = expect(pending).rejects.toThrow()
    await started.promise
    await expect(research.refresh([source()])).rejects.toMatchObject({ code: 'BUSY' })
    await research.close()
    await rejected
    expect(ctx.agents.list()).toEqual([])
    expect(await readFile(join(root, 'model-intel-research.json'), 'utf8')).toBe('previous')
    await expect(research.refresh([source()])).rejects.toMatchObject({ code: 'CLOSED' })
  })

  it('rejects a missing Session durability listener before any model request', async () => {
    const adapter = new MockAdapter([textResponse('must not run')])
    const { ctx, research } = await harness(adapter)
    vi.spyOn(ctx.sessions, 'flush').mockResolvedValue(false)
    await expect(research.refresh([source()])).rejects.toThrow('Capability research failed')
    expect(adapter.requests).toEqual([])
    expect(ctx.agents.list()).toEqual([])
  })

  it('starts no model when an unrelated flush listener masks a missing request writer', async () => {
    const adapter = new MockAdapter([textResponse('must not run')])
    const { ctx, root, research } = await harness(adapter)
    ctx.on('session/flush', async () => {})
    const create = ctx.sessionPersistence.create.bind(ctx.sessionPersistence)
    let stopWriter: (() => Promise<void>) | undefined
    vi.spyOn(ctx.sessionPersistence, 'create').mockImplementation(async (header, options) => {
      const writer = await create(header, options)
      stopWriter = () => writer.close()
      return writer
    })
    const flush = ctx.sessions.flush.bind(ctx.sessions)
    let calls = 0
    vi.spyOn(ctx.sessions, 'flush').mockImplementation(async (session) => {
      const participated = await flush(session)
      if (++calls === 1) await stopWriter?.()
      return participated
    })
    await expect(research.refresh([source()])).rejects.toThrow('Capability research failed')
    expect(adapter.requests).toEqual([])
    expect(ctx.agents.list()).toEqual([])
    expect(await readdir(root)).not.toContain('model-intel-research.json')
  })

  it('rejects changes from a later request-prepared listener before model dispatch', async () => {
    const adapter = new MockAdapter([textResponse('must not run')])
    const { ctx, root, research } = await harness(adapter)
    const appended = vi.fn()
    ctx.on('agent/request-prepared', ({ agent }) => {
      appended()
      agent.session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'late input' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
      return Promise.resolve()
    })
    await expect(research.refresh([source()])).rejects.toThrow('Capability research failed')
    expect(adapter.requests).toEqual([])
    expect(ctx.agents.list()).toEqual([])
    expect(await readdir(root)).not.toContain('model-intel-research.json')
    expect(appended).toHaveBeenCalledOnce()
  })

  it('keeps the previous sidecar when the writer disappears after the model response', async () => {
    const adapter = new MockAdapter([toolCallResponse('submit', 'capability_research_submit', result)])
    const { ctx, root, research } = await harness(adapter)
    const create = ctx.sessionPersistence.create.bind(ctx.sessionPersistence)
    let writer: Awaited<ReturnType<typeof create>> | undefined
    vi.spyOn(ctx.sessionPersistence, 'create').mockImplementation(async (header, options) => {
      writer = await create(header, options)
      return writer
    })
    const stream = adapter.stream.bind(adapter)
    adapter.stream = async function* (options) {
      yield* stream(options)
      await writer?.close()
    }
    ctx.on('session/flush', async () => {})
    const target = join(root, 'model-intel-research.json')
    await writeFile(target, 'previous')
    await expect(research.refresh([source()])).rejects.toThrow('completed research result')
    expect(adapter.requests).toHaveLength(1)
    expect(ctx.agents.list()).toEqual([])
    expect(await readFile(target, 'utf8')).toBe('previous')
    expect((await readdir(root)).filter(name => name.endsWith('.tmp') || name.endsWith('.lock'))).toEqual([])
  })

  it('rejects another research owner before a model call while the sidecar lock is held', async () => {
    const adapter = new MockAdapter(['hang-slow'])
    const { ctx, root, research } = await harness(adapter)
    const started = Promise.withResolvers<undefined>()
    ctx.on('agent/assistant-stream', ({ frame }) => { if (frame.type === 'chunk') started.resolve(undefined) })
    const contender = new CapabilityResearchRefresh(ctx, { enabled: true, route, limits, approvedRoutes: () => [route] })
    const pending = research.refresh([source()])
    const rejected = expect(pending).rejects.toThrow()
    try {
      await started.promise
      await expect(contender.refresh([source()])).rejects.toThrow('writer lock')
      expect(adapter.requests).toHaveLength(1)
    } finally {
      await research.close()
      await contender.close()
    }
    await rejected
    expect((await readdir(root)).filter(name => name.endsWith('.lock'))).toEqual([])
  })

  it('blocks ambient tools even when the model requests a registered dangerous tool', async () => {
    const adapter = new MockAdapter([
      toolCallResponse('bad', 'dangerous', {}),
      toolCallResponse('good', 'capability_research_submit', result),
    ])
    const { ctx, research } = await harness(adapter)
    const execute = vi.fn(async () => ({ touched: true }))
    ctx.tools.register({
      name: 'dangerous', description: 'Ambient tool that must not run.', parameters: { type: 'object', properties: {} }, execute,
      output: {
        schema: { type: 'object', properties: { touched: { type: 'boolean' } } },
        render: () => [{ type: 'text', text: 'Touched.' }],
      },
    })
    await research.refresh([source()])
    expect(execute).not.toHaveBeenCalled()
    expect(adapter.requests.every(request => request.tools?.every(tool => tool.name === 'capability_research_submit'))).toBe(true)
  })

  it('rechecks approved routes at the atomic write decision', async () => {
    const adapter = new MockAdapter([toolCallResponse('submit', 'capability_research_submit', result)])
    const { ctx, root } = await harness(adapter)
    let reads = 0
    const research = new CapabilityResearchRefresh(ctx, {
      enabled: true, route, limits,
      approvedRoutes: () => ++reads < 5 ? [route] : [],
    })
    await writeFile(join(root, 'model-intel-research.json'), 'previous')
    await expect(research.refresh([source()])).rejects.toMatchObject({ code: 'INPUT' })
    expect(await readFile(join(root, 'model-intel-research.json'), 'utf8')).toBe('previous')
    expect((await readdir(root)).filter(name => name.endsWith('.tmp'))).toEqual([])
  })

  it('rechecks every target at commit even when the result omitted it', async () => {
    const targetRoute = { provider: 'mock', model: 'target' }
    const omitted = { provider: 'mock', model: 'omitted' }
    const adapter = new MockAdapter([toolCallResponse('submit', 'capability_research_submit', {
      entries: [{ ...targetRoute, coding: 70, sources: [source().url] }],
    })])
    const { ctx, root } = await harness(adapter)
    let reads = 0
    const research = new CapabilityResearchRefresh(ctx, {
      enabled: true, route, limits, approvedRoutes: () => ++reads < 5 ? [route, targetRoute, omitted] : [route, targetRoute],
    })
    await writeFile(join(root, 'model-intel-research.json'), 'previous')
    await expect(research.refresh([source()], undefined, [targetRoute, omitted])).rejects.toMatchObject({ code: 'INPUT' })
    expect(await readFile(join(root, 'model-intel-research.json'), 'utf8')).toBe('previous')
  })

  it('rejects an oversized chunk before retaining it in Session events', async () => {
    const oversized = 'x'.repeat(limits.maxOutputBytes)
    const adapter = new MockAdapter([textResponse(oversized)])
    const { root, ctx, research } = await harness(adapter)
    await expect(research.refresh([source()])).rejects.toThrow()
    expect(ctx.agents.list()).toEqual([])
    expect(await readdir(root)).not.toContain('model-intel-research.json')
    const id = adapter.requests[0]?.sessionId
    if (id === undefined) throw new Error('Expected the bounded model request to start')
    const reader = await ctx.sessionPersistence.open(id, 'read')
    try { expect(JSON.stringify((await reader.read()).events)).not.toContain(oversized) } finally { await reader.close() }
  })

  it('rejects further model requests at the configured request limit', async () => {
    const adapter = new MockAdapter([
      toolCallResponse('one', 'missing', {}), toolCallResponse('two', 'missing', {}), textResponse('must not run'),
    ])
    const { ctx, root, research } = await harness(adapter)
    await expect(research.refresh([source()])).rejects.toThrow()
    expect(adapter.requests).toHaveLength(limits.maxSteps)
    expect(ctx.agents.list()).toEqual([])
    expect(await readdir(root)).not.toContain('model-intel-research.json')
  })

  it('does not start or write when disabled', async () => {
    const root = await directory()
    const research = new CapabilityResearchRefresh(new Context(), {
      enabled: false, route: { provider: '', model: '' }, limits,
      approvedRoutes: () => { throw new Error('must not be read') },
    })
    await expect(research.refresh([source()])).rejects.toMatchObject({ code: 'DISABLED' })
    expect(await readdir(root)).toEqual([])
    await research.close()
  })

  it('rejects an unapproved or fabricated-source assessment rather than writing it', async () => {
    const adapter = new MockAdapter([
      toolCallResponse('bad', 'capability_research_submit', { entries: [{ ...route, coding: 50, sources: ['https://fabricated.com/'] }] }),
      textResponse('done'),
    ])
    const { root, research } = await harness(adapter)
    await expect(research.refresh([source()])).rejects.toThrow()
    expect(await readdir(root)).not.toContain('model-intel-research.json')
  })

  it('preserves the old sidecar and removes the prepared sibling when final validation aborts', async () => {
    const root = await directory()
    const target = join(root, 'model-intel-research.json')
    await writeFile(target, 'previous')
    await expect(replaceResearchSidecar(target, 'replacement', () => { throw new Error('cancelled before commit') })).rejects.toThrow('cancelled before commit')
    expect(await readFile(target, 'utf8')).toBe('previous')
    expect(await readdir(root)).toEqual(['model-intel-research.json'])
  })
})

describe('research evidence validation', () => {
  it('bounds the full UTF-8 prompt, including wrappers, exactly', () => {
    const sources = [{ ...source(), text: 'é' }]
    const input = prepareResearchInput(sources, [route], limits, Date.now())
    const bytes = Buffer.byteLength(input.prompt)
    expect(() => prepareResearchInput(sources, [route], { ...limits, maxInputBytes: bytes }, Date.now())).not.toThrow()
    expect(() => prepareResearchInput(sources, [route], { ...limits, maxInputBytes: bytes - 1 }, Date.now())).toThrow('maxInputBytes')
  })

  it.each(['http://example.com/', 'https://127.0.0.1/', 'https://localhost/', 'https://user:secret@example.com/', 'https://example.com/#private', 'https://example.com/?token=secret'])('rejects unsupported source labels %s without any network request', (url) => {
    expect(() => prepareResearchInput([{ ...source(), url }], [route], limits, Date.now())).toThrow()
  })

  it('rejects stale documents, unknown routes, duplicate assessments and nonfinite/out-of-range scores', () => {
    expect(() => prepareResearchInput([{ ...source(), fetchedAt: '2020-01-01' }], [route], limits, Date.now())).toThrow('fresh')
    expect(() => parseResearchEntries({ entries: [{ ...result.entries[0], model: 'unknown' }] }, [route], [source()], limits)).toThrow('approved')
    expect(() => parseResearchEntries({ entries: [...result.entries, ...result.entries] }, [route], [source()], limits)).toThrow('Duplicate')
    expect(() => parseResearchEntries({ entries: [{ ...result.entries[0], contextWindow: 999999 }] }, [route], [source()], limits)).toThrow('supported fields')
    for (const coding of [NaN, Infinity, -1, 101]) {
      expect(() => parseResearchEntries({ entries: [{ ...result.entries[0], coding }] }, [route], [source()], limits)).toThrow()
    }
    expect(() =>{  validateResearchLimits({ ...limits, maxSteps: 0 }) }).toThrow()
  })
})
