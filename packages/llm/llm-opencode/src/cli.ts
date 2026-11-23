/**
 * `OpenCodeCliAdapter`: an {@link LlmAdapter} that generates through the
 * local `opencode run --format json` command.
 *
 * OpenCode's free tier admits only genuine OpenCode clients, and it expects
 * OpenCode's native tool declarations on every request. The CLI is that
 * client, so this transport serves free models, including tool-capable turns,
 * with no Zen key or login. Each turn sends the complete Harness transcript on
 * stdin, with offered Harness tools described by the fenced text protocol from
 * `zen-gate.ts`. Fenced calls return to the Harness as tool-call chunks and
 * run only through Harness tools.
 *
 * OpenCode's native tools must never run. Two independent guards keep their
 * declarations on the request while blocking execution:
 * - the generated agent requires `ask` permission for every tool, and
 *   `opencode run` rejects every ask automatically;
 * - a generated plugin throws from `tool.execute.before`.
 *
 * A turn that ends with a blocked native call and no fenced call fails with
 * `SERVER`, so the Harness retry policy decides whether to try again.
 *
 * The private project directory holding that configuration is created lazily
 * and removed by {@link OpenCodeCliAdapter.dispose}. Model discovery reads
 * `opencode api --standalone get /api/model` (OpenCode 2.x) and lists active,
 * zero-cost `opencode` models.
 *
 * @module dsh-llm-opencode/cli
 */

import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import {
  LlmAdapter,
  LlmError,
  type GenerateOptions,
  type LlmModelInfo,
  type LlmResolvedModelInfo,
  type ResolvedRetryPolicy,
  type StreamChunk,
  type TokenUsage,
} from '@deepseek-ai/dsh-llm'
import { reasoningFor, renderPrompt, variantFor, wireTokens } from './adapter.ts'
import { EXECUTABLE_ENV } from './transport.ts'
import { augmentSystemWithTextProtocol, parseFreeTextTools } from './zen-gate.ts'

/** Agent id written into the private project directory. */
export const CLI_AGENT_ID = 'anton-harness-cli'

/** Validated facts one CLI operation needs. */
export interface OpenCodeCliConnection {
  /** Selector label for this route. */
  displayName: string
  /** Explicit executable path; absent searches the usual install locations. */
  executable?: string
  /** Default per-request output cap. */
  maxTokens: number
  /** Context capacity used when discovery reports none. */
  defaultContextWindow: number
  /** Ceiling for one turn, from spawn to process exit. */
  requestTimeoutMs: number
  /** Ceiling for one discovery command. */
  discoveryTimeoutMs: number
  /** Provider-owned retry policy. */
  retryPolicy: ResolvedRetryPolicy
}

/** One finished process run. */
export interface CliRunResult {
  /** Exit code; `null` when a signal ended the process. */
  code: number | null
  /** Captured standard output when no line consumer was supplied. */
  stdout: string
  /** Tail of standard error, for diagnostics. */
  stderr: string
}

/** Options for one CLI process run. */
export interface CliRunOptions {
  /** Text written to stdin, which is then closed. */
  input?: string
  /** Process working directory. */
  cwd?: string
  /** Caller cancellation; ends the whole process group. */
  signal?: AbortSignal
  /** Hard bound after which the process group is killed. */
  timeoutMs: number
  /** Receives each stdout line; stdout is not captured when present. */
  onLine?: (line: string) => void
}

/**
 * Run one OpenCode command. Rejects with `TRANSPORT` when the executable
 * cannot start, `TIMEOUT` on the time bound, and `ABORTED` on cancellation.
 */
export type CliRunner = (executable: string, args: readonly string[], options: CliRunOptions) => Promise<CliRunResult>

/** Constructor options. */
export interface OpenCodeCliAdapterOptions {
  /** Validated connection facts for a provider. */
  options: (provider: string) => OpenCodeCliConnection
  /** Process runner; defaults to {@link runOpenCodeProcess}. */
  run?: CliRunner
  /** Executable lookup; defaults to {@link findOpenCodeExecutable}. */
  findExecutable?: (configured: string | undefined) => string | undefined
}

interface CliModel {
  id: string
  name: string
  contextWindow?: number
  variants: string[]
}

const STDERR_LIMIT = 20_000
const KILL_GRACE_MS = 250

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Locate the OpenCode executable: the configured path, then `OPENCODE_EXECUTABLE`,
 * then `~/.opencode/bin` and the Homebrew locations, else bare `opencode` on `PATH`.
 * @param configured - explicit path from configuration.
 * @param env - environment to read `OPENCODE_EXECUTABLE` from.
 * @returns the executable path or command name to spawn.
 */
export function findOpenCodeExecutable(
  configured: string | undefined,
  env: Record<string, string | undefined> = process.env,
): string {
  if (configured !== undefined) return configured
  const fromEnv = env[EXECUTABLE_ENV]
  if (fromEnv !== undefined && fromEnv.length > 0) return fromEnv
  for (const candidate of [join(homedir(), '.opencode', 'bin', 'opencode'), '/opt/homebrew/bin/opencode', '/usr/local/bin/opencode']) {
    if (existsSync(candidate)) return candidate
  }
  return 'opencode'
}

/**
 * Production process runner. The child runs in its own process group so a
 * timeout or cancellation also ends any process the launcher started.
 * @param executable - command to spawn.
 * @param args - command arguments.
 * @param options - stdin, working directory, cancellation, and time bound.
 * @returns exit code and captured output.
 * @throws LlmError with `TRANSPORT`, `TIMEOUT`, or `ABORTED`.
 */
export const runOpenCodeProcess: CliRunner = async (executable, args, options) => {
  if (options.signal?.aborted === true) throw new LlmError('llm-opencode: request aborted by caller', 'ABORTED')
  const child = spawn(executable, [...args], {
    stdio: ['pipe', 'pipe', 'pipe'],
    cwd: options.cwd,
    env: { ...process.env, OPENCODE_DISABLE_UPDATE_CHECK: '1' },
    detached: process.platform !== 'win32',
  })
  let stdout = ''
  let stderr = ''
  let failure: LlmError | undefined
  const signalGroup = (signal: NodeJS.Signals): void => {
    if (child.pid === undefined) return
    try {
      if (process.platform === 'win32') child.kill(signal)
      else process.kill(-child.pid, signal)
    } catch {
      // ESRCH: the group already exited.
    }
  }
  let killTimer: ReturnType<typeof setTimeout> | undefined
  const stop = (error: LlmError): void => {
    if (failure !== undefined) return
    failure = error
    signalGroup('SIGTERM')
    killTimer = setTimeout(() => {
      signalGroup('SIGKILL')
    }, KILL_GRACE_MS)
  }
  const abort = (): void => {
    stop(new LlmError('llm-opencode: request aborted by caller', 'ABORTED'))
  }
  options.signal?.addEventListener('abort', abort, { once: true })
  const timer = setTimeout(() => {
    stop(new LlmError(`llm-opencode: opencode did not finish within ${String(options.timeoutMs)}ms`, 'TIMEOUT'))
  }, options.timeoutMs)
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk: string) => {
    stderr = (stderr + chunk).slice(-STDERR_LIMIT)
  })
  child.stdin.on('error', (error: NodeJS.ErrnoException) => {
    // EPIPE: the CLI exited before reading stdin; its exit code and stderr explain why.
    if (error.code !== 'EPIPE') stop(new LlmError(`llm-opencode: opencode stdin failed: ${error.message}`, 'TRANSPORT', { cause: error }))
  })
  try {
    const closed = once(child, 'close') as Promise<[number | null]>
    await once(child, 'spawn')
    child.stdin.end(options.input ?? '')
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
    for await (const line of lines) {
      if (options.onLine === undefined) stdout += `${line}\n`
      else options.onLine(line)
    }
    const [code] = await closed
    if (failure !== undefined) throw failure
    return { code, stdout, stderr }
  } catch (error: unknown) {
    if (failure !== undefined) throw failure
    if (error instanceof LlmError) {
      stop(error)
      throw error
    }
    const cause = error instanceof Error ? error : new Error(String(error))
    stop(new LlmError(`llm-opencode: could not run ${executable}: ${cause.message}`, 'TRANSPORT', { cause }))
    throw failure ?? cause
  } finally {
    clearTimeout(timer)
    if (killTimer !== undefined && failure === undefined) clearTimeout(killTimer)
    options.signal?.removeEventListener('abort', abort)
  }
}

/**
 * Read `opencode api get /api/model` output into active, zero-cost `opencode` models.
 * A model with any paid cost tier is excluded.
 * @param stdout - command output; a JSON `{data: [...]}` envelope.
 * @returns discovered free models, in output order.
 * @throws LlmError with `SERVER` when the output is not the expected JSON.
 */
export function parseCliModels(stdout: string): CliModel[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout)
  } catch (error: unknown) {
    throw new LlmError('llm-opencode: opencode model discovery printed invalid JSON', 'SERVER', { cause: error })
  }
  const data = isRecord(parsed) ? parsed.data : undefined
  if (!Array.isArray(data)) throw new LlmError('llm-opencode: opencode model discovery returned no model list', 'SERVER')
  const models: CliModel[] = []
  for (const entry of data) {
    if (!isRecord(entry) || entry.providerID !== 'opencode' || entry.enabled === false) continue
    if (typeof entry.id !== 'string' || entry.id.length === 0 || /[\s/#]/.test(entry.id)) continue
    const costs = Array.isArray(entry.cost) ? entry.cost : []
    const free = costs.every(cost => isRecord(cost) && cost.input === 0 && cost.output === 0)
    if (!free) continue
    const limit = isRecord(entry.limit) ? entry.limit : undefined
    const context = typeof limit?.context === 'number' && limit.context > 0 ? limit.context : undefined
    const variants = Array.isArray(entry.variants)
      ? entry.variants.flatMap(variant => isRecord(variant) && typeof variant.id === 'string' ? [variant.id] : [])
      : []
    models.push({
      id: entry.id,
      name: typeof entry.name === 'string' && entry.name.length > 0 ? entry.name : entry.id,
      ...context === undefined ? {} : { contextWindow: context },
      variants,
    })
  }
  return models
}

/** Accumulated result of one `opencode run` turn. */
export interface CliTurn {
  text: string
  reasoning: string
  usage?: TokenUsage
  length: boolean
  nativeTools: string[]
  error?: string
}

/**
 * Fold one `--format json` output line into the turn. Non-JSON lines are
 * plugin log output and are kept as diagnostics.
 * @param turn - accumulated turn, mutated in place.
 * @param line - one stdout line.
 * @returns the non-JSON line for diagnostics, else undefined.
 * @throws LlmError with `SERVER` for a JSON event without the expected fields.
 */
export function foldCliEvent(turn: CliTurn, line: string): string | undefined {
  if (line.trim().length === 0) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    return line
  }
  if (!isRecord(parsed) || typeof parsed.type !== 'string') {
    throw new LlmError('llm-opencode: opencode printed an invalid event', 'SERVER')
  }
  const part = isRecord(parsed.part) ? parsed.part : undefined
  switch (parsed.type) {
    case 'text':
    case 'reasoning':
      if (typeof part?.text !== 'string') throw new LlmError('llm-opencode: opencode printed an event without text', 'SERVER')
      if (parsed.type === 'text') turn.text += part.text
      else turn.reasoning += part.text
      return undefined
    case 'step_finish': {
      if (/length|max.?tokens/i.test(String(part?.reason ?? ''))) turn.length = true
      const usage = wireTokens(part?.tokens)
      if (usage !== undefined) turn.usage = usage
      return undefined
    }
    case 'tool_use':
      turn.nativeTools.push(typeof part?.tool === 'string' ? part.tool : 'unknown')
      return undefined
    case 'error': {
      const error = isRecord(parsed.error) ? parsed.error : undefined
      const data = isRecord(error?.data) ? error.data : undefined
      const message = data?.message ?? error?.message ?? error?.name
      turn.error = typeof message === 'string' && message.length > 0 ? message : line
      return undefined
    }
    default:
      // Lifecycle events (step_start and later additions) carry no turn content.
      return undefined
  }
}

/**
 * Map an OpenCode error message to the Harness failure class.
 * @param message - error text reported by OpenCode.
 * @returns the failure code the retry policy reads.
 */
export function cliErrorCode(message: string): 'RATE_LIMIT' | 'AUTH' | 'MODEL_UNAVAILABLE' | 'OVERLOADED' | 'SERVER' {
  if (/rate.?limit|429|too many requests/i.test(message)) return 'RATE_LIMIT'
  if (/unauthori[sz]ed|401|403|forbidden|api key/i.test(message)) return 'AUTH'
  if (/model.*(not found|unavailable|not supported)|ModelNotFound/i.test(message)) return 'MODEL_UNAVAILABLE'
  if (/overloaded|503|capacity/i.test(message)) return 'OVERLOADED'
  return 'SERVER'
}

const AGENT_FILE = `---
description: Anton Harness model backend. Harness tool calls are emitted as fenced text.
mode: primary
permission:
  "*": ask
---
You are the model backend for the Anton Harness. OpenCode native tools are disabled. Reply in plain text, or request a Harness tool with the fenced tool protocol described in the prompt.
`

const BLOCKER_PLUGIN = `export const AntonNativeToolBlocker = async () => ({
  "tool.execute.before": async (input) => {
    throw new Error("Native OpenCode tool " + input.tool + " is disabled. Request a Harness tool with a fenced tool block instead.")
  },
})
`

/** Text generation through the local OpenCode CLI with Harness-owned tools. */
export class OpenCodeCliAdapter extends LlmAdapter {
  readonly #options: OpenCodeCliAdapterOptions['options']
  readonly #run: CliRunner
  readonly #find: (configured: string | undefined) => string | undefined
  readonly #models = new Map<string, CliModel[]>()
  #dir: Promise<string> | undefined

  constructor(options: OpenCodeCliAdapterOptions) {
    super()
    this.#options = options.options
    this.#run = options.run ?? runOpenCodeProcess
    this.#find = options.findExecutable ?? (configured => findOpenCodeExecutable(configured))
  }

  override providerInfo(provider: string): { id: string; name: string } {
    return { id: provider, name: this.#options(provider).displayName }
  }

  override providerRetryPolicy(provider: string): ResolvedRetryPolicy {
    return this.#options(provider).retryPolicy
  }

  /** Remove the private project directory. */
  async dispose(): Promise<void> {
    const dir = this.#dir
    this.#dir = undefined
    if (dir === undefined) return
    const path = await dir.catch(() => undefined)
    if (path !== undefined) await rm(path, { recursive: true, force: true })
  }

  /**
   * List the CLI's free models. A missing or failing CLI yields an empty
   * picker so the route stays registered and recovers on the next query.
   */
  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    let models: CliModel[]
    try {
      models = await this.discover(provider)
    } catch {
      return []
    }
    return models.map(model => ({ provider, id: model.id, name: model.name }))
  }

  override async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    const connection = this.#options(provider)
    if (!this.#models.has(provider)) await this.listModels(provider)
    const entry = this.#models.get(provider)?.find(candidate => candidate.id === model)
    const reasoning = entry === undefined ? undefined : reasoningFor(entry.variants)
    return {
      provider,
      id: model,
      name: entry?.name ?? model,
      context: { contextWindow: entry?.contextWindow ?? connection.defaultContextWindow },
      defaultMaxTokens: connection.maxTokens,
      ...reasoning === undefined ? {} : { reasoning },
    }
  }

  override async * stream(options: GenerateOptions): AsyncGenerator<StreamChunk> {
    let toolCalls = false
    for await (const chunk of parseFreeTextTools(this.turn(augmentSystemWithTextProtocol(options)), `call_opencode_${randomUUID()}`, options.tools)) {
      if (chunk.type === 'block-end' && chunk.block.type === 'tool-call') toolCalls = true
      yield chunk.type === 'finish' && toolCalls && chunk.reason.kind === 'stop'
        ? { ...chunk, reason: { kind: 'tool-calls' } }
        : chunk
    }
  }

  private async discover(provider: string): Promise<CliModel[]> {
    const connection = this.#options(provider)
    const result = await this.#run(this.executable(connection), ['api', '--standalone', 'get', '/api/model'], {
      timeoutMs: connection.discoveryTimeoutMs,
    })
    if (result.code !== 0) {
      throw new LlmError(`llm-opencode: opencode model discovery exited with ${String(result.code)}: ${result.stderr.trim()}`, 'SERVER')
    }
    const models = parseCliModels(result.stdout)
    this.#models.set(provider, models)
    return models
  }

  private executable(connection: OpenCodeCliConnection): string {
    return this.#find(connection.executable) ?? 'opencode'
  }

  private projectDir(): Promise<string> {
    this.#dir ??= (async () => {
      const dir = await mkdtemp(join(tmpdir(), 'dsh-opencode-cli-'))
      const config = join(dir, '.opencode')
      await mkdir(join(config, 'agents'), { recursive: true })
      await mkdir(join(config, 'plugins'), { recursive: true })
      // The Harness owns compaction; OpenCode's would stream a summary as reply text.
      await writeFile(join(config, 'opencode.json'), JSON.stringify({ compaction: { auto: false } }), 'utf8')
      await writeFile(join(config, 'agents', `${CLI_AGENT_ID}.md`), AGENT_FILE, 'utf8')
      await writeFile(join(config, 'plugins', 'anton-native-tool-blocker.js'), BLOCKER_PLUGIN, 'utf8')
      return dir
    })().catch((error: unknown) => {
      this.#dir = undefined
      throw new LlmError('llm-opencode: could not create the OpenCode CLI project directory', 'TRANSPORT', { cause: error })
    })
    return this.#dir
  }

  private async * turn(options: GenerateOptions): AsyncGenerator<StreamChunk> {
    const connection = this.#options(options.provider)
    const prompt = renderPrompt(options.system, options.messages)
    if (!this.#models.has(options.provider)) await this.listModels(options.provider)
    const entry = this.#models.get(options.provider)?.find(candidate => candidate.id === options.model)
    const effort = options.reasoningEffort === undefined ? undefined : String(options.reasoningEffort)
    const variant = variantFor(effort, entry?.variants ?? [])
    const cwd = await this.projectDir()
    const turn: CliTurn = { text: '', reasoning: '', length: false, nativeTools: [] }
    let diagnostics = ''
    const result = await this.#run(this.executable(connection), [
      'run',
      '-m', `opencode/${options.model}${variant === undefined ? '' : `#${variant}`}`,
      '--agent', CLI_AGENT_ID,
      '--format', 'json',
      '--standalone',
      ...variant === undefined ? [] : ['--thinking'],
    ], {
      input: prompt,
      cwd,
      timeoutMs: connection.requestTimeoutMs,
      ...options.signal === undefined ? {} : { signal: options.signal },
      onLine: (line) => {
        const stray = foldCliEvent(turn, line)
        if (stray !== undefined) diagnostics = `${diagnostics}\n${stray}`.slice(-STDERR_LIMIT)
      },
    })
    if (turn.error !== undefined) throw new LlmError(`llm-opencode: ${turn.error}`, cliErrorCode(turn.error))
    if (result.code !== 0) {
      const detail = `${result.stderr}${diagnostics}`.trim()
      throw new LlmError(`llm-opencode: opencode run exited with ${String(result.code)}${detail.length > 0 ? `: ${detail}` : ''}`, cliErrorCode(detail))
    }
    const fenced = /```tool\s*\n/.test(turn.text)
    if (turn.nativeTools.length > 0 && !fenced && turn.text.trim().length === 0) {
      throw new LlmError(`llm-opencode: the model requested blocked native OpenCode tools (${turn.nativeTools.join(', ')}) instead of a Harness tool`, 'SERVER')
    }
    if (turn.text.trim().length === 0 && turn.reasoning.trim().length === 0) {
      throw new LlmError('llm-opencode: opencode returned an empty response', 'EMPTY_RESPONSE')
    }
    let index = 0
    if (turn.reasoning.length > 0) {
      yield { type: 'block-start', index, blockType: 'reasoning' }
      yield { type: 'reasoning-delta', index, text: turn.reasoning }
      yield { type: 'block-end', index, block: { type: 'reasoning', text: turn.reasoning } }
      index += 1
    }
    if (turn.text.length > 0) {
      yield { type: 'block-start', index, blockType: 'text' }
      yield { type: 'text-delta', index, text: turn.text }
      yield { type: 'block-end', index, block: { type: 'text', text: turn.text } }
    }
    if (turn.usage !== undefined) yield { type: 'usage', usage: turn.usage }
    yield { type: 'finish', reason: { kind: turn.length ? 'max-tokens' : 'stop' } }
  }
}
