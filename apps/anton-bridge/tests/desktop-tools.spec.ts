/**
 * The desktop-tools plugin the Anton app copies into the Harness profile:
 * registration shape, the bridge calls each tool makes, the owner each call
 * carries, and the page outline it hands the model.
 */

import { afterEach, describe, expect, it, vi } from 'vitest'
import { apply } from '../src/desktop-tools.ts'

interface RegisteredTool {
  name: string
  description: string
  execute: (args: Record<string, unknown>, execution: { signal?: AbortSignal; agent?: { id: string } }) => Promise<string>
}

/** The exact live Agent every browser call is made on behalf of. */
const EXECUTION = { agent: { id: 'agent-a' } }

/** Collect the tools an apply call registers, in registration order. */
function register(publishNative?: (notice: { id: string; title: string; body: string }) => void): Map<string, RegisteredTool> {
  const tools = new Map<string, RegisteredTool>()
  const context: Parameters<typeof apply>[0] = {
    get: () => publishNative === undefined ? undefined : { publishNative, subscribeSettlements: () => () => {} },
    inject: () => {},
    on: () => {},
    tools: {
      register(tool: RegisteredTool) {
        tools.set(tool.name, tool)
        return () => tools.delete(tool.name)
      },
    },
    effect(setup: () => () => void) {
      setup()
    },
  }
  apply(context)
  return tools
}

/** Stub the bridge with one canned JSON answer per call. */
function stubBridge(payload: Record<string, unknown>, status = 200): ReturnType<typeof vi.fn> {
  const fetchMock = vi.fn(async () => new Response(JSON.stringify(payload), { status }))
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

/** The JSON body of the Nth bridge call, parsed for assertions. */
function bodyOf(fetchMock: ReturnType<typeof vi.fn>, index = 0): Record<string, unknown> {
  const init = fetchMock.mock.calls[index]?.[1] as { body?: string } | undefined
  return JSON.parse(init?.body ?? '{}') as Record<string, unknown>
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('anton desktop tools', () => {
  it('registers the isolated-browser and notification tools', () => {
    expect([...register().keys()]).toEqual([
      'browser_open', 'browser_tabs', 'browser_read', 'browser_navigate',
      'browser_fill', 'browser_click', 'browser_close', 'notify',
    ])
  })

  it('opens a URL as the calling Agent and names the tab it owns', async () => {
    const fetchMock = stubBridge({ ok: true, tabId: 'tab-a', title: 'Sign in' })
    await expect(register().get('browser_open')!.execute({ url: 'https://example.com/login' }, EXECUTION))
      .resolves.toBe('opened in the Anton browser: Sign in (tab tab-a)')
    expect(fetchMock).toHaveBeenCalledWith('http://127.0.0.1:3742/bridge/api/chrome/open', expect.objectContaining({
      method: 'POST',
    }))
    expect(bodyOf(fetchMock)).toEqual({ url: 'https://example.com/login', owner: 'agent-a' })
    const headers = fetchMock.mock.calls[0]?.[1]?.headers as Headers
    expect(headers.get('authorization')).toMatch(/^Bearer/)
  })

  it('lists only this Agent\'s tabs', async () => {
    const fetchMock = stubBridge({ tabs: [{ tabId: 'tab-a', title: 'A', url: 'https://a.example' }] })
    await expect(register().get('browser_tabs')!.execute({}, EXECUTION)).resolves.toContain('tab-a')
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('/bridge/api/chrome/tabs?owner=agent-a')
  })

  it('renders the form outline of the named tab with usable selectors', async () => {
    const fetchMock = stubBridge({
      title: 'Sign in',
      url: 'https://example.com/login',
      text: 'Welcome back',
      forms: [
        { tag: 'input', type: 'email', id: 'email', label: 'Email', value: 'a@b.c' },
        { tag: 'input', type: 'password', id: 'pw', value: '(password set?)' },
        { tag: 'select', name: 'region', options: ['EU', 'US'] },
      ],
      buttons: ['Sign in', ''],
    })
    const outline = await register().get('browser_read')!.execute({ tabId: 'tab-a' }, EXECUTION)
    expect(outline).toContain('PAGE: Sign in (https://example.com/login)')
    expect(outline).toContain("- input[type=email] #email label 'Email' value 'a@b.c' (selector: #email)")
    expect(outline).toContain('(selector: [name=region])')
    expect(outline).toContain("BUTTONS:\n- 'Sign in'")
    expect(outline).not.toContain("- ''")
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('owner=agent-a&tabId=tab-a')
  })

  it('refuses to read without an explicit tab', async () => {
    const fetchMock = stubBridge({})
    await expect(register().get('browser_read')!.execute({}, EXECUTION)).rejects.toThrow(/tab id/)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('refuses a browser call without a live Agent', async () => {
    const fetchMock = stubBridge({ tabs: [] })
    await expect(register().get('browser_tabs')!.execute({}, {})).rejects.toThrow(/exact live Agent/)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('navigates and closes one owned tab', async () => {
    const fetchMock = vi.fn(async (input: unknown) => String(input).endsWith('/chrome/navigate')
      ? new Response(JSON.stringify({ tabId: 'tab-a', url: 'https://example.com/' }), { status: 200 })
      : new Response(JSON.stringify({ closed: true, tabId: 'tab-a' }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    await expect(register().get('browser_navigate')!.execute({ tabId: 'tab-a', url: 'https://example.com' }, EXECUTION))
      .resolves.toContain('tab-a')
    expect(bodyOf(fetchMock, 0)).toEqual({ tabId: 'tab-a', url: 'https://example.com', owner: 'agent-a' })
    await expect(register().get('browser_close')!.execute({ tabId: 'tab-a' }, EXECUTION)).resolves.toBe('closed tab tab-a')
    expect(bodyOf(fetchMock, 1)).toEqual({ tabId: 'tab-a', owner: 'agent-a' })
  })

  it('names the page it fills, so the result is verifiable', async () => {
    const fetchMock = vi.fn(async (input: unknown) => String(input).includes('/chrome/read')
      ? new Response(JSON.stringify({ title: 'Sign in', url: 'https://example.com' }), { status: 200 })
      : new Response(JSON.stringify({ output: "OK: filled '#email' with 'a@b.c' on 'Sign in' (field now: 'a@b.c')" }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    await expect(register().get('browser_fill')!.execute(
      { tabId: 'tab-a', selector: '#email', value: 'a@b.c' },
      EXECUTION,
    )).resolves.toContain("field now: 'a@b.c'")
    const act = fetchMock.mock.calls.find(call => String(call[0]).endsWith('/chrome/act'))
    expect(act).toBeDefined()
    const init = (act as unknown[])[1] as { body: string }
    expect(JSON.parse(init.body)).toMatchObject({
      action: 'fill', owner: 'agent-a', tabId: 'tab-a', selector: '#email', pageTitle: 'Sign in',
    })
  })

  it('clicks only in the named owned tab', async () => {
    const fetchMock = vi.fn(async (input: unknown) => String(input).includes('/chrome/read')
      ? new Response(JSON.stringify({ title: 'Checkout' }), { status: 200 })
      : new Response(JSON.stringify({ output: "OK: clicked 'button' on 'Checkout'" }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    await expect(register().get('browser_click')!.execute({ tabId: 'tab-a', selector: 'button' }, EXECUTION))
      .resolves.toContain("clicked 'button'")
    const act = fetchMock.mock.calls.find(call => String(call[0]).endsWith('/chrome/act'))
    expect(JSON.parse(((act as unknown[])[1] as { body: string }).body)).toMatchObject({
      action: 'click', owner: 'agent-a', tabId: 'tab-a', selector: 'button',
    })
  })

  it('queues a notification', async () => {
    const fetchMock = stubBridge({ id: 'notify-1', queued: true })
    await expect(register().get('notify')!.execute(
      { title: 'Build finished', body: 'The release build passed.' },
      {},
    )).resolves.toBe('Notification queued.')
    expect(fetchMock).toHaveBeenCalledWith('http://127.0.0.1:3742/bridge/api/notify', expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ title: 'Build finished', body: 'The release build passed.' }),
    }))
    const headers = fetchMock.mock.calls[0]?.[1]?.headers as Headers
    expect(headers.get('authorization')).toBeNull()
  })

  it('adds only an accepted native notice to the optional owner inbox', async () => {
    const publishNative = vi.fn()
    const tool = register(publishNative).get('notify')!
    stubBridge({ id: 'native-id', queued: true })
    await tool.execute({ title: ' ', body: ' Ready ' }, {})
    expect(publishNative).toHaveBeenCalledExactlyOnceWith({ id: 'native-id', title: 'Anton', body: 'Ready' })
    stubBridge({ error: 'refused' }, 403)
    await expect(tool.execute({ body: 'Not accepted' }, {})).rejects.toThrow('HTTP 403')
    expect(publishNative).toHaveBeenCalledOnce()
    await expect(tool.execute({ body: ' ' }, {})).rejects.toThrow('body is required')
  })

  it('queues background job and agent completions through the bridge', async () => {
    const published = vi.fn()
    const fetchMock = stubBridge({ id: 'queued', queued: true })
    type DesktopContext = Parameters<typeof apply>[0]
    type Listener<Event extends string> = Extract<Parameters<DesktopContext['on']>, [Event, unknown]>[1]
    let sessionEnded: Listener<'session/event'> | undefined
    let subagentEnded: Listener<'subagent/end'> | undefined
    const userNotifications = {
      publishNative: published,
      subscribeSettlements: (listener: (job: { kind: string; status: 'completed' | 'failed' | 'killed' }) => void) => {
        listener({ kind: 'bash', status: 'failed' })
        return () => {}
      },
    }
    const context: DesktopContext = {
      get: () => userNotifications,
      inject: (_keys, setup) => setup({ ...context, userNotifications }),
      on(...[event, listener]) {
        if (event === 'session/event') sessionEnded = listener
        else subagentEnded = listener
      },
      tools: { register: () => () => {} },
      effect: (setup) => { setup() },
    }
    apply(context)
    sessionEnded?.({ header: {} }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    sessionEnded?.({ header: { origin: 'subagent' } }, { type: 'turn/end', data: { reason: { kind: 'completed' } } })
    subagentEnded?.({ id: 'child', runId: 'run', provider: 'Research', stopReason: 'completed',
      lastAssistantMessage: [{ type: 'text', text: 'The checks passed.' }] })
    expect(fetchMock).toHaveBeenCalledTimes(3)
    expect(bodyOf(fetchMock, 0)).toEqual({ title: 'Background job failed', body: 'Shell job', backgroundOnly: true })
    expect(bodyOf(fetchMock, 1)).toMatchObject({ title: 'Agent response ready', backgroundOnly: true })
    expect(bodyOf(fetchMock, 2)).toEqual({ title: 'Subagent completed', body: 'Research', backgroundOnly: true })
    expect(published).toHaveBeenCalledExactlyOnceWith({
      id: 'subagent:run', title: 'Subagent completed', body: 'The checks passed.', sessionId: 'child',
    })
  })

  it('reports an unreachable app instead of a transport error', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('connect ECONNREFUSED') }))
    await expect(register().get('notify')!.execute({ body: 'hello' }, {}))
      .rejects.toThrow(/Anton is not running/)
  })

  it('surfaces a refused call with its status', async () => {
    stubBridge({ error: 'selector_required' }, 400)
    await expect(register().get('browser_click')!.execute({ tabId: 'tab-a', selector: '' }, EXECUTION))
      .rejects.toThrow(/HTTP 400/)
  })
})
