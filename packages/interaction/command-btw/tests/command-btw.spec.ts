import { describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Include from '@deepseek-ai/cordis-plugin-include'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import SessionStore from '@deepseek-ai/dsh-session'
import * as commandBtw from '@deepseek-ai/dsh-command-btw'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { CommandDefinitionId, type CommandInvocation } from '@deepseek-ai/dsh-commands'
import type { CommandResult } from '@deepseek-ai/dsh-commands/types'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SubagentActivation } from '@deepseek-ai/dsh-subagent'
import { apply, Config } from '../src/index.ts'
import { hasSubjectOverlap, subjectTerms } from '../src/relevance.ts'

type Route = Config['routes'][number]

/** A configuration with the given routes and fallback; every other field is the shipped default. */
function configWith(routes: readonly Route[], fallback: Config['fallback'] = 'inherit-parent'): Config {
  return {
    routes: [...routes],
    fallback,
    spawnProvider: 'spawn',
    forkProvider: 'fork',
    maxDepth: 1,
    label: 'Side question',
  }
}

const config = configWith([])

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((next, fail) => { resolve = next; reject = fail })
  return { promise, resolve, reject }
}

function agent(id = 'parent', messages: readonly string[] = [], model: { provider: string; model: string } | undefined = { provider: 'parent', model: 'parent-model' }): Agent {
  const userMessages = messages.map(text => ({ role: 'user' as const, content: [{ type: 'text' as const, text }] }))
  return {
    id: SessionId(id),
    options: {},
    session: { deriveMessages: () => userMessages } as Agent['session'],
    model: { current: () => model } as Agent['model'],
    inbox: {} as Agent['inbox'],
    ctx: new Context(),
    status: 'idle',
    send: () => {},
    followup: () => {},
    steer: () => {},
    inject: () => {},
    cancel: () => {},
    runMaintenance: () => Promise.resolve(),
    whenIdle: () => Promise.resolve(),
  }
}

function invocation(agentValue: Agent, rawInput: string, signal = new AbortController().signal): CommandInvocation {
  return { commandId: CommandDefinitionId('btw-test') as never, agent: agentValue, rawInput, attachments: [], signal }
}

function activation(childId = 'child') {
  const settlement = deferred<never>()
  const dispose = vi.fn(async () => {})
  const value: SubagentActivation = { childId: SessionId(childId), result: settlement.promise, dispose }
  return { value, settlement, dispose }
}

/** Register the command with the given configuration and return its handler. */
function command(ctx: Context, cfg: Config = config): (invocation: CommandInvocation) => Promise<CommandResult> {
  let handler: ((request: CommandInvocation) => Promise<CommandResult>) | undefined
  ctx.provide('commands', {
    register: (definition: { handler: (request: CommandInvocation) => Promise<CommandResult> }) => {
      handler = definition.handler
      return () => {}
    },
  })
  apply(ctx, cfg)
  if (handler === undefined) throw new Error('btw handler was not registered')
  return handler
}

function provideStart(ctx: Context, start: ReturnType<typeof vi.fn>): void {
  ctx.provide('subagents', { startActivation: start })
}

/** The spec the command passed to `startActivation` on its first call. */
function startSpec(start: ReturnType<typeof vi.fn>): unknown {
  const spec: unknown = start.mock.calls[0]?.[0]
  return spec
}

function provideLlm(ctx: Context, resolve: (route: Route) => Promise<Route>): void {
  ctx.provide('llm', {
    captureCallConfigAdmission: () => ({
      assertCurrent: () => {},
      resolve: (route: Route) => resolve(route),
    }),
  })
}

describe('/btw', () => {
  it('returns usage without starting a child for an empty question', async () => {
    const ctx = new Context()
    const start = vi.fn()
    provideStart(ctx, start)
    provideLlm(ctx, async route => route)
    const result = await command(ctx)(invocation(agent(), '  '))
    expect(result).toEqual({ kind: 'error', text: 'Usage: /btw <question>' })
    expect(start).not.toHaveBeenCalled()
  })

  it('uses the context relation seam to fork related questions', async () => {
    const ctx = new Context()
    const started = activation()
    const start = vi.fn(async () => started.value)
    provideStart(ctx, start)
    provideLlm(ctx, async route => route)
    ctx.provide('contextRelation', { classify: vi.fn(async () => 'related' as const) })
    const result = await command(ctx)(invocation(agent(), 'How does this work?'))
    expect(startSpec(start)).toMatchObject({ provider: 'fork', delivery: 'caller' })
    expect(result).toMatchObject({ kind: 'success', meta: { relation: 'related', childSessionId: 'child', mode: 'continuable' } })
    started.settlement.resolve({} as never)
  })

  it('uses lexical fallback to spawn unrelated questions', async () => {
    const ctx = new Context()
    const started = activation()
    const start = vi.fn(async () => started.value)
    provideStart(ctx, start)
    provideLlm(ctx, async route => route)
    await command(ctx)(invocation(agent('parent', ['Discuss database migrations']), 'Explain watercolor painting'))
    expect(startSpec(start)).toMatchObject({ provider: 'spawn' })
    started.settlement.resolve({} as never)
  })

  it('starts caller-delivered work and returns child metadata without awaiting settlement', async () => {
    const ctx = new Context()
    const started = activation('sidecar')
    const start = vi.fn(async () => started.value)
    provideStart(ctx, start)
    provideLlm(ctx, async route => route)
    const result = await command(ctx)(invocation(agent('parent', ['Refactor auth']), 'What changes auth?'))
    expect(startSpec(start)).toMatchObject({
      delivery: 'caller',
      request: { maxDepth: 1, prompt: [{ type: 'text', text: 'What changes auth?' }] },
    })
    expect(result).toMatchObject({ kind: 'success', meta: { kind: 'btw', parentSessionId: 'parent', childSessionId: 'sidecar' } })
    expect(started.dispose).not.toHaveBeenCalled()
    started.settlement.resolve({} as never)
  })

  it('disposes a pending activation after cancellation', async () => {
    const ctx = new Context()
    const started = activation()
    const start = vi.fn(async () => started.value)
    provideStart(ctx, start)
    provideLlm(ctx, async route => route)
    const controller = new AbortController()
    await command(ctx)(invocation(agent('parent', ['Cache invalidation']), 'Cache expiry?', controller.signal))
    controller.abort()
    await vi.waitFor(() => { expect(started.dispose).toHaveBeenCalledOnce() })
    started.settlement.resolve({} as never)
  })

  it('falls back to the next available configured route', async () => {
    const ctx = new Context()
    const started = activation()
    const start = vi.fn(async () => started.value)
    provideStart(ctx, start)
    const calls: string[] = []
    ctx.provide('llm', {
      captureCallConfigAdmission: (provider: string) => ({
        assertCurrent: () => {},
        resolve: async (route: Route) => {
          calls.push(provider)
          if (provider === 'first') throw new LlmError('missing', 'NO_ADAPTER')
          return route
        },
      }),
    })
    const handler = command(ctx, configWith([{ provider: 'first', model: 'a' }, { provider: 'second', model: 'b' }]))
    await handler(invocation(agent('parent', ['routing']), 'Routing question'))
    expect(calls).toEqual(['first', 'second'])
    expect(startSpec(start)).toMatchObject({ request: { agentOptions: { provider: 'second', model: 'b' } } })
    started.settlement.resolve({} as never)
  })

  it('renders unavailable-route error or inherits the parent route by fallback policy', async () => {
    const unavailable = async (): Promise<Route> => { throw new LlmError('missing', 'NO_ADAPTER') }
    const errorCtx = new Context()
    provideStart(errorCtx, vi.fn())
    provideLlm(errorCtx, unavailable)
    const errorHandler = command(errorCtx, configWith([{ provider: 'gone', model: 'none' }], 'error'))
    await expect(errorHandler(invocation(agent('parent', ['route']), 'Question'))).resolves.toEqual({
      kind: 'error',
      text: 'No configured /btw model route is available. Configure a route or select inherit-parent fallback.',
    })

    const inheritedCtx = new Context()
    const started = activation()
    const start = vi.fn(async () => started.value)
    provideStart(inheritedCtx, start)
    provideLlm(inheritedCtx, unavailable)
    const inheritedHandler = command(inheritedCtx, configWith([{ provider: 'gone', model: 'none' }]))
    await inheritedHandler(invocation(agent('parent', ['route'], { provider: 'parent', model: 'parent-model' }), 'Question'))
    expect(startSpec(start)).toMatchObject({ request: { agentOptions: { provider: 'parent', model: 'parent-model' } } })
    started.settlement.resolve({} as never)
  })
})

describe('relevance fallback', () => {
  it('removes stop words and short terms from subject terms', () => {
    expect([...subjectTerms('What is the API with an app?')]).toEqual(['api', 'app'])
  })

  it('recognizes substantive overlap but not unrelated text', () => {
    expect(hasSubjectOverlap('How should database migrations run?', ['Discuss database migrations and backups.'])).toBe(true)
    expect(hasSubjectOverlap('How should watercolor painting work?', ['Discuss database migrations and backups.'])).toBe(false)
  })
})

/** Loader fixture providers satisfy `/btw` dependencies without starting a child. */
const fakeLlm = {
  name: 'fake-llm',
  inject: [],
  apply(ctx: Context): void { ctx.provide('llm', {} as never) },
}

/** Loader fixture providers satisfy `/btw` dependencies without starting a child. */
const fakeSubagents = {
  name: 'fake-subagents',
  inject: [],
  apply(ctx: Context): void { ctx.provide('subagents', {} as never) },
}

describe('/btw Loader composition', () => {
  it('registers the command from a Loader boot with its required service seams', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-btw-loader-'))
    const configPath = join(root, 'cordis.yml')
    const ctx = new Context()
    try {
      await writeFile(configPath, [
        "- name: '@deepseek-ai/dsh-session'",
        "- name: '@deepseek-ai/dsh-commands'",
        "- name: '@fixture/llm'",
        "- name: '@fixture/subagents'",
        "- name: '@deepseek-ai/dsh-command-btw'",
        '  config:',
        '    routes: []',
        '    fallback: inherit-parent',
        '    spawnProvider: spawn',
        '    forkProvider: fork',
        '    maxDepth: 1',
        '    label: Side question',
        '',
      ].join('\n'))
      ctx.baseUrl = pathToFileURL(root).href + '/'
      await ctx.plugin(Loader)
      ctx.loader.builtins.include = Include
      const modules = new Map<string, unknown>([
        ['@deepseek-ai/dsh-session', SessionStore],
        ['@deepseek-ai/dsh-commands', CommandRuntime],
        ['@fixture/llm', fakeLlm],
        ['@fixture/subagents', fakeSubagents],
        ['@deepseek-ai/dsh-command-btw', commandBtw],
      ])
      ctx.loader.internal = {
        version: 'v2',
        async import(specifier: string): Promise<unknown> {
          const module = modules.get(specifier)
          if (module === undefined) throw new Error(`unexpected Loader import: ${specifier}`)
          return module
        },
      } as NonNullable<typeof ctx.loader.internal>
      await ctx.loader.create({ name: 'cordis:include', config: { path: pathToFileURL(configPath).href } })
      await ctx.loader.await()
      expect(ctx.commands.find(agent('loader'), 'btw')).toMatchObject({
        definitionId: '@deepseek-ai/dsh-command-btw',
        name: 'btw',
      })
    } finally {
      await ctx.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    }
  })
})
