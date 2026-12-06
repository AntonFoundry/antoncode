/**
 * Anton desktop tools: a visible browser the agent can drive, and desktop
 * notifications.
 *
 * The Anton app copies this module into the Harness profile as
 * `plugins/anton-desktop-tools.js`, so it loads in every session of the
 * composition. The bridge owns both resources — one Chrome process on a
 * separate profile, and the notification queue the Mac app drains — and these
 * tools translate one call into one loopback request and return what the page
 * or the queue reported.
 *
 * The browser is an isolated Chrome profile, not the user's own: no personal
 * cookies or tabs are reachable, and every action lands in a window the user
 * can see, grab, and close. Each tab belongs to the Agent that opened it; every
 * tab operation names the tab explicitly and is checked against that owner.
 *
 * @module anton-desktop-tools
 */

/** The bridge's loopback base; ambient builds share the app's port. */
const BRIDGE = `http://127.0.0.1:${process.env.ANTON_BRIDGE_PORT ?? '3742'}`
/** Per-launch browser capability the Anton app passes to this Harness process. */
const BROWSER_CAPABILITY = process.env.ANTON_DESKTOP_TOOLS_CAPABILITY ?? ''

/** One launched tool call, carrying the caller's cancellation and exact Agent. */
interface ToolExecution {
  signal?: AbortSignal
  agent?: { id: string }
}

/** One registered tool, as the Harness tools service stores it. */
interface ToolDefinition {
  name: string
  description: string
  parameters: Record<string, unknown>
  output: {
    schema: Record<string, unknown>
    render: (args: unknown, value: unknown) => Array<Record<string, unknown>>
  }
  execute: (args: Record<string, unknown>, execution: ToolExecution) => Promise<string>
}

interface Notice {
  id: string
  title: string
  body: string
  sessionId?: string
}

interface NotificationService {
  publishNative(notice: Notice): void
  subscribeSettlements(listener: (job: { kind: string; status: 'completed' | 'failed' | 'killed' }) => void): () => void
}

type SessionObserver = (session: { header: { origin?: 'subagent' } }, event: { type: string; data: { reason?: { kind: string } } }) => void
type SubagentObserver = (run: {
  id: string
  runId: string
  provider: string
  stopReason: string
  lastAssistantMessage?: readonly { type: string; text?: string }[]
}) => void

/** The slice of the plugin context this module contributes to. */
interface DesktopToolsContext {
  get(key: 'userNotifications'): NotificationService | undefined
  inject(keys: ['userNotifications'], setup: (scope: DesktopToolsContext & { userNotifications: NotificationService }) => void): void
  on(...registration: ['session/event', SessionObserver] | ['subagent/end', SubagentObserver]): void
  tools: {
    register: (tool: ToolDefinition, label?: string) => () => void
  }
  effect: (setup: () => () => void, label: string) => void
}

function queueBackground(title: string, body: string): void {
  void callBridge('/bridge/api/notify', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title, body, backgroundOnly: true }),
  }).catch((error) => { console.warn('Anton could not queue a background notification', error) })
}

export const name = 'anton-desktop-tools'
export const inject = ['tools']

/** Render one tool result as plain text, the only shape these tools return. */
const text = (_args: unknown, value: unknown): Array<Record<string, unknown>> => [
  { type: 'text', text: String(value) },
]

/**
 * Call one bridge endpoint, translating a refused or unavailable bridge into
 * a message the model can act on rather than a transport stack. Browser
 * endpoints carry the per-launch capability; notifications do not need it.
 * @param path - bridge path beginning with `/bridge/api`.
 * @param init - fetch options for the call.
 * @returns the parsed JSON body.
 * @throws Error when the bridge is down or the call was refused.
 */
async function callBridge(path: string, init: RequestInit = {}): Promise<Record<string, unknown>> {
  let response: Response
  const headers = new Headers(init.headers)
  if (path.startsWith('/bridge/api/chrome/')) headers.set('authorization', `Bearer ${BROWSER_CAPABILITY}`)
  try {
    response = await fetch(`${BRIDGE}${path}`, { ...init, headers })
  } catch {
    throw new Error('Anton is not running, so its desktop tools are unavailable. Ask the user to open Anton.')
  }
  if (!response.ok) {
    throw new Error(`anton bridge ${path} failed: HTTP ${response.status} ${(await response.text()).slice(0, 200)}`)
  }
  return await response.json() as Record<string, unknown>
}

/**
 * The exact Agent that owns a browser tab. The Host supplies it; a call
 * without one cannot address the Anton browser.
 * @param execution - the tool call being served.
 * @returns the owning Agent identity.
 * @throws Error when the call carries no live Agent.
 */
function ownerOf(execution: ToolExecution): string {
  const owner = execution.agent?.id
  if (owner === undefined || owner === '') throw new Error('Anton browser tools require an exact live Agent.')
  return owner
}

/** A required explicit tab identifier, from browser_open or browser_tabs. */
function tabOf(args: Record<string, unknown>): string {
  const tabId = typeof args.tabId === 'string' ? args.tabId.trim() : ''
  if (tabId === '') throw new Error('A tab id from browser_open or browser_tabs is required.')
  return tabId
}

/** The title of a tab this Agent owns, used to name a page in an action result. */
async function tabTitle(tabId: string, owner: string, signal?: AbortSignal): Promise<string> {
  const page = await callBridge(`/bridge/api/chrome/read?owner=${encodeURIComponent(owner)}&tabId=${encodeURIComponent(tabId)}`, { signal })
    .catch(() => undefined)
  return typeof page?.title === 'string' && page.title !== '' ? page.title : 'current page'
}

/**
 * Register the browser and notification tools on the injected tools service.
 * @param ctx - plugin context carrying the tools service.
 */
export function apply(ctx: DesktopToolsContext): void {
  ctx.inject(['userNotifications'], (scope) => {
    scope.effect(() => scope.userNotifications.subscribeSettlements(({ kind, status }) => {
      const outcome = status === 'killed' ? 'stopped' : status
      queueBackground(`Background job ${outcome}`, kind === 'bash' ? 'Shell job' : kind)
    }), 'anton.desktop.background-job-notices')
    scope.on('session/event', (session, event) => {
      if (session.header.origin !== 'subagent' && event.type === 'turn/end' && event.data.reason?.kind === 'completed') {
        queueBackground('Agent response ready', 'Open Anton to read the response.')
      }
    })
    scope.on('subagent/end', ({ id, runId, provider, stopReason, lastAssistantMessage }) => {
      const outcome = stopReason === 'completed' ? 'completed' : stopReason === 'aborted' ? 'stopped' : 'failed'
      const title = `Subagent ${outcome}`
      const excerpt = lastAssistantMessage?.find(block => block.type === 'text' && block.text?.trim())?.text?.trim()
      scope.userNotifications.publishNative({
        id: `subagent:${runId}`, title, body: excerpt === undefined ? provider : excerpt.slice(0, 360), sessionId: id,
      })
      if (stopReason !== 'aborted') queueBackground(title, provider)
    })
  })
  ctx.effect(() => ctx.tools.register({
    name: 'browser_open',
    description: 'Open an http(s) URL in a new tab of the visible Anton browser (an isolated profile, not the user\'s own). The tab is owned by this Agent; the result names its tab id for browser_read, browser_fill, browser_click, browser_navigate, and browser_close.',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: 'http(s) URL to open' },
      },
      required: ['url'],
    },
    output: { schema: { type: 'string' }, render: text },
    async execute(args, execution) {
      const body = await callBridge('/bridge/api/chrome/open', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url: args.url, owner: ownerOf(execution) }),
        signal: execution.signal,
      })
      const title = typeof body.title === 'string' ? body.title : ''
      const tabId = typeof body.tabId === 'string' ? body.tabId : ''
      return `opened in the Anton browser${title === '' ? '' : `: ${title}`}${tabId === '' ? '' : ` (tab ${tabId})`}`
    },
  }), 'anton.desktop.browser.open')

  ctx.effect(() => ctx.tools.register({
    name: 'browser_tabs',
    description: 'List this Agent\'s tabs in the Anton browser with their tab ids, titles, and URLs. Use the tab id with the other browser tools.',
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'string' }, render: text },
    async execute(_args, execution) {
      const owner = encodeURIComponent(ownerOf(execution))
      const value = await callBridge(`/bridge/api/chrome/tabs?owner=${owner}`, { signal: execution.signal })
      return JSON.stringify(value.tabs ?? [], null, 2)
    },
  }), 'anton.desktop.browser.tabs')

  ctx.effect(() => ctx.tools.register({
    name: 'browser_read',
    description: 'Read one of this Agent\'s tabs in the Anton browser: page text, URL, and a form outline (fields, labels, selectors, buttons). Use it to see what a page offers before filling or clicking.',
    parameters: {
      type: 'object',
      properties: { tabId: { type: 'string', description: 'Tab id from browser_open or browser_tabs.' } },
      required: ['tabId'],
    },
    output: { schema: { type: 'string' }, render: text },
    async execute(args, execution) {
      const owner = encodeURIComponent(ownerOf(execution))
      const tab = encodeURIComponent(tabOf(args))
      const page = await callBridge(`/bridge/api/chrome/read?owner=${owner}&tabId=${tab}`, { signal: execution.signal })
      const forms = Array.isArray(page.forms) ? page.forms as Array<Record<string, unknown>> : []
      const buttons = Array.isArray(page.buttons) ? page.buttons as unknown[] : []
      const outline = forms.map((field) => {
        const bits = [
          `${String(field.tag)}${field.type === undefined ? '' : `[type=${String(field.type)}]`}`,
          field.id === undefined ? '' : `#${String(field.id)}`,
          field.name === undefined ? '' : `[name=${String(field.name)}]`,
          field.label === undefined ? (field.placeholder === undefined ? '' : `placeholder '${String(field.placeholder)}'`) : `label '${String(field.label)}'`,
          field.value === undefined ? '' : `value '${String(field.value)}'`,
        ]
        if (Array.isArray(field.options)) bits.push(`options: ${(field.options as unknown[]).map(String).join(' | ')}`)
        const selector = field.id !== undefined ? `#${String(field.id)}`
          : field.name !== undefined ? `[name=${String(field.name)}]`
            : `${String(field.tag)}${field.type === undefined ? '' : `[type=${String(field.type)}]`}`
        return `- ${bits.filter(Boolean).join(' ')} (selector: ${selector})`
      }).join('\n')
      const labels = buttons.filter((label): label is string => typeof label === 'string' && label !== '')
        .map(label => `- '${label}'`).join('\n')
      return `PAGE: ${String(page.title)} (${String(page.url)})\n\nTEXT:\n${String(page.text)}\n\nFORM FIELDS:\n${outline === '' ? '(none)' : outline}\n\nBUTTONS:\n${labels === '' ? '(none)' : labels}`
    },
  }), 'anton.desktop.browser.read')

  ctx.effect(() => ctx.tools.register({
    name: 'browser_navigate',
    description: 'Navigate one of this Agent\'s tabs in the Anton browser to an http(s) URL.',
    parameters: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: 'Tab id from browser_open or browser_tabs.' },
        url: { type: 'string', description: 'Destination http(s) URL.' },
      },
      required: ['tabId', 'url'],
    },
    output: { schema: { type: 'string' }, render: text },
    async execute(args, execution) {
      const value = await callBridge('/bridge/api/chrome/navigate', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ tabId: tabOf(args), url: args.url, owner: ownerOf(execution) }), signal: execution.signal,
      })
      return `navigated tab ${String(value.tabId)} to ${String(value.url)}`
    },
  }), 'anton.desktop.browser.navigate')

  ctx.effect(() => ctx.tools.register({
    name: 'browser_fill',
    description: 'Fill one form field in one of this Agent\'s tabs. Selectors come from browser_read\'s form outline. One field per call; click the submit control with browser_click afterwards.',
    parameters: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: 'Tab id from browser_open or browser_tabs.' },
        selector: { type: 'string', description: 'CSS selector of the field, from browser_read (e.g. #email or input[name=q])' },
        value: { type: 'string', description: 'Text to type into the field' },
      },
      required: ['tabId', 'selector', 'value'],
    },
    output: { schema: { type: 'string' }, render: text },
    async execute(args, execution) {
      const owner = ownerOf(execution)
      const tabId = tabOf(args)
      const body = await callBridge('/bridge/api/chrome/act', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          action: 'fill',
          owner,
          tabId,
          selector: String(args.selector),
          value: String(args.value),
          pageTitle: await tabTitle(tabId, owner, execution.signal),
        }),
        signal: execution.signal,
      })
      return String(body.output)
    },
  }), 'anton.desktop.browser.fill')

  ctx.effect(() => ctx.tools.register({
    name: 'browser_click',
    description: 'Click one element in one of this Agent\'s tabs (button, link, submit). Prefer browser_fill for every field, then one browser_click of the submit control.',
    parameters: {
      type: 'object',
      properties: {
        tabId: { type: 'string', description: 'Tab id from browser_open or browser_tabs.' },
        selector: { type: 'string', description: 'CSS selector of the element to click' },
      },
      required: ['tabId', 'selector'],
    },
    output: { schema: { type: 'string' }, render: text },
    async execute(args, execution) {
      const owner = ownerOf(execution)
      const tabId = tabOf(args)
      const body = await callBridge('/bridge/api/chrome/act', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          action: 'click',
          owner,
          tabId,
          selector: String(args.selector),
          pageTitle: await tabTitle(tabId, owner, execution.signal),
        }),
        signal: execution.signal,
      })
      return String(body.output)
    },
  }), 'anton.desktop.browser.click')

  ctx.effect(() => ctx.tools.register({
    name: 'browser_close',
    description: 'Close one of this Agent\'s tabs in the Anton browser.',
    parameters: {
      type: 'object', properties: { tabId: { type: 'string', description: 'Tab id from browser_open or browser_tabs.' } }, required: ['tabId'],
    },
    output: { schema: { type: 'string' }, render: text },
    async execute(args, execution) {
      const tabId = tabOf(args)
      await callBridge('/bridge/api/chrome/close', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ tabId, owner: ownerOf(execution) }), signal: execution.signal,
      })
      return `closed tab ${tabId}`
    },
  }), 'anton.desktop.browser.close')

  ctx.effect(() => ctx.tools.register({
    name: 'notify',
    description: 'Notify the user about a finished task or something they should see now. The notice can appear in Anton’s notification inbox and macOS. Use a short summary without secrets or private messages; use agent mail for coordination.',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Short notification title' },
        body: { type: 'string', description: 'Notification body text' },
      },
      required: ['body'],
    },
    output: { schema: { type: 'string' }, render: text },
    async execute(args, execution) {
      const title = typeof args.title === 'string' ? args.title.trim().slice(0, 200) || 'Anton' : 'Anton'
      if (typeof args.body !== 'string' || args.body.trim() === '') throw new Error('A notification body is required.')
      const body = args.body.trim().slice(0, 2000)
      const receipt = await callBridge('/bridge/api/notify', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title, body }),
        signal: execution.signal,
      })
      if (typeof receipt.id === 'string' && receipt.queued === true) {
        const sessionId = execution.agent?.id
        ctx.get('userNotifications')?.publishNative({ id: receipt.id, title, body, ...sessionId === undefined ? {} : { sessionId } })
      }
      return 'Notification queued.'
    },
  }), 'anton.desktop.notify')
}
