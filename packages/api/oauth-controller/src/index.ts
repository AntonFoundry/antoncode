/** Authenticated Models-page operations for the Host-owned subscription login flows. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-llm-opencode'
import type {} from '@deepseek-ai/dsh-llm-claude'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { OpencodeConsoleLoginFlow } from './console-login.ts'
import type { ClaudeLoginView, OpencodeLoginView } from './types.ts'

/** The part of the Console login the controller drives; tests may inject it. */
export interface OpencodeConsoleLoginApi {
  start(): Promise<OpencodeLoginView>
  status(loginId: string): Promise<OpencodeLoginView | undefined>
  cancel(loginId: string): OpencodeLoginView | undefined
}

export type { ClaudeLoginView, OpencodeLoginOrg, OpencodeLoginView } from './types.ts'

/** Token-free progress and completion for OpenCode and Claude logins. */
export class OAuthController extends TypertRemoteService {
  /** Console device-flow logins, owned here because no plugin provides them. */
  private consoleFlow: OpencodeConsoleLoginFlow | undefined

  /** @param ctx - Host context containing the login flows installed by the LLM plugins. */
  constructor(ctx: Context) { super(ctx, 'oauthController', { namespace: 'oauth' }) }

  /**
   * Start an OpenCode device-code login without exposing credentials.
   * @returns pending login progress and its device code.
   */
  @Remote
  async startOpencode(): Promise<OpencodeLoginView> { return this.opencode().start() }

  /**
   * Read token-free progress for an existing OpenCode login.
   * @param loginId - active login id.
   * @returns current login progress.
   * @throws RemoteError when the login no longer exists or the flow is unavailable.
   */
  @Remote
  statusOpencode(loginId: string): OpencodeLoginView {
    const view = this.opencode().snapshot(loginId)
    if (view === undefined) throw new RemoteError('gateway/bad-request', 'OpenCode login no longer exists', {})
    return view
  }

  /**
   * Persist an approved OpenCode login for the selected workspace.
   * @param loginId - approved login id.
   * @param orgID - billed workspace id; omission leaves the session unbilled.
   * @returns persisted login progress.
   * @throws Error when approval, credential persistence, or the login flow fails.
   */
  @Remote
  async selectOpencode(loginId: string, orgID?: string): Promise<OpencodeLoginView> {
    return this.opencode().select(loginId, orgID)
  }

  /**
   * Cancel an existing OpenCode login.
   * @param loginId - active login id.
   * @returns terminal login progress.
   * @throws RemoteError when the login no longer exists or the flow is unavailable.
   */
  @Remote
  cancelOpencode(loginId: string): OpencodeLoginView {
    const view = this.opencode().cancel(loginId)
    if (view === undefined) throw new RemoteError('gateway/bad-request', 'OpenCode login no longer exists', {})
    return view
  }

  /**
   * Start a Claude browser-approval login without exposing credentials.
   * @returns pending login progress and its approval link.
   */
  @Remote
  startClaude(): ClaudeLoginView { return this.claude().start() }

  /**
   * Exchange a browser approval code and persist the Claude session.
   * @param loginId - pending login id.
   * @param pasted - browser approval code, optionally followed by its #state.
   * @returns persisted login progress.
   * @throws Error when approval, credential persistence, or the login flow fails.
   */
  @Remote
  async submitClaude(loginId: string, pasted: string): Promise<ClaudeLoginView> {
    return this.claude().submit(loginId, pasted)
  }

  /**
   * Cancel an existing Claude login.
   * @param loginId - active login id.
   * @returns terminal login progress.
   * @throws RemoteError when the login no longer exists or the flow is unavailable.
   */
  @Remote
  cancelClaude(loginId: string): ClaudeLoginView {
    const view = this.claude().cancel(loginId)
    if (view === undefined) throw new RemoteError('gateway/bad-request', 'Claude login no longer exists', {})
    return view
  }

  /**
   * Start a Console device-code sign-in without exposing credentials. The
   * approved credential lands in the Console plugin's own `credential.json`,
   * so the workspace's models pick it up on their next sync.
   * @returns pending login progress and its device code.
   */
  @Remote
  startOpencodeConsole(): Promise<OpencodeLoginView> { return this.console().start() }

  /**
   * Read token-free progress for a Console sign-in, polling the token
   * endpoint when the code's pacing allows.
   * @param loginId - active login id.
   * @returns current login progress.
   * @throws RemoteError when the login no longer exists.
   */
  @Remote
  async statusOpencodeConsole(loginId: string): Promise<OpencodeLoginView> {
    const view = await this.console().status(loginId)
    if (view === undefined) throw new RemoteError('gateway/bad-request', 'OpenCode Console login no longer exists', {})
    return view
  }

  /**
   * Cancel a Console sign-in.
   * @param loginId - active login id.
   * @returns terminal login progress.
   * @throws RemoteError when the login no longer exists.
   */
  @Remote
  async cancelOpencodeConsole(loginId: string): Promise<OpencodeLoginView> {
    const view = await this.console().cancel(loginId)
    if (view === undefined) throw new RemoteError('gateway/bad-request', 'OpenCode Console login no longer exists', {})
    return view
  }

  private opencode() {
    const flow = this.ctx.get('opencodeOAuth')
    if (flow === undefined) throw new RemoteError('gateway/internal', 'OpenCode login is unavailable', {})
    return flow
  }

  private claude() {
    const flow = this.ctx.get('claudeOAuth')
    if (flow === undefined) throw new RemoteError('gateway/internal', 'Claude login is unavailable', {})
    return flow
  }

  private console(): OpencodeConsoleLoginApi {
    const provided = this.ctx.get('opencodeConsoleOAuth') as OpencodeConsoleLoginApi | undefined
    return provided ?? (this.consoleFlow ??= new OpencodeConsoleLoginFlow())
  }
}

export default OAuthController
