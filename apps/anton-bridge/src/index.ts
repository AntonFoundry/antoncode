import { startBonjour, stopBonjourProcess } from './bonjour.ts'
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { dirname, basename, join, resolve } from 'node:path'
import { getChromeManager } from './chrome.ts'
import { readNativeConsentKey } from './consent-key.ts'
import { credentialRef } from './context-credentials.ts'
import { isDesktopPath, lanChallengeResponse, lanDecision, readLanAccess } from './lan-access.ts'
import { removeObsoleteToolsRow, upsertDesktopToolsRow } from './profile-migration.ts'
import { CONSOLE_KEY_ENV, storedCredentialRef } from './console-credential.ts'
import { NativeChallengeInbox } from './consent-challenges.ts'
import { signForwardedMailRequest } from './consent-forward.ts'
import { createBusyReader, HarnessChangeGate, parseGateOptions } from './busy-guard.ts'
import type { BusyRead, GateResult } from './busy-guard.ts'

// Kept only in process memory. Absent for standalone bridge launches.
const nativeConsentKey = readNativeConsentKey()
const nativeChallenges = new NativeChallengeInbox(nativeConsentKey === undefined
  ? undefined : Buffer.from(nativeConsentKey, 'base64'))

const bridgePort = portFromEnv('ANTON_BRIDGE_PORT', 3742)
const harnessPort = portFromEnv('ANTON_HARNESS_PORT', 3080)
const profile = process.env.ANTON_DSH_PROFILE ?? 'web'
const nodeBinary = process.env.ANTON_NODE_BINARY ?? 'node'
// The harness ships as built JavaScript (apps/cli/lib/bin.js), not source:
// no import loader is needed. A deployment that runs from source sets
// ANTON_HARNESS_LOADER=tsx/esm and points ANTON_HARNESS_ENTRY at src/bin.ts.
const harnessLoader = process.env.ANTON_HARNESS_LOADER ?? ''
const autoStart = process.env.ANTON_AUTO_START !== 'false'
const harnessUrl = `http://127.0.0.1:${harnessPort}`
const harnessWebSocketUrl = `ws://127.0.0.1:${harnessPort}`
const bridgeUrl = `http://antoncode.localhost:${bridgePort}`
/** Per-launch secret for the isolated-browser endpoints; never persisted and never logged. */
const desktopToolsCapability = randomBytes(32).toString('base64url')

let harnessProcess: Bun.Subprocess | undefined
/** Set by the settings UI; consumed once by the Mac app's engine restart poll. */
let engineRestartRequested = false
/** Serializes bridge lifecycle requests so two callers cannot replace one child concurrently. */
let harnessLifecycle: Promise<void> = Promise.resolve()
const startedAt = new Date().toISOString()

type BridgeSocketData = {
  /** Downlink path and query, relayed verbatim to Harness. */
  downlink: string
  /** The browser's cookie header: Harness authenticates downlinks by its session cookie. */
  cookie?: string | undefined
  upstream?: WebSocket
  /** Browser messages received before the upstream connection opened, in order. */
  pending: (string | Buffer)[]
}

/**
 * The running Harness's launch token, read from its Web readiness URL.
 * Harness requires it once per browser to mint its session cookie; the
 * value changes with every Harness process.
 */
let harnessLaunchToken: string | undefined

type BridgeConfig = {
  contextEndpoint?: string
}

function portFromEnv(name: string, fallback: number): number {
  const value = Number(process.env[name] ?? fallback)
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    throw new Error(`${name} must be a TCP port number`)
  }
  return value
}

const configPath = process.env.ANTON_BRIDGE_CONFIG ?? join(homedir(), '.anton', 'bridge.json')

function normalizeContextEndpoint(value: string): string {
  const endpoint = new URL(value.trim())
  if (endpoint.protocol !== 'http:' && endpoint.protocol !== 'https:') {
    throw new Error('c0ntext endpoint must use http or https')
  }
  if (endpoint.username !== '' || endpoint.password !== '') {
    throw new Error('c0ntext endpoint must not embed credentials')
  }
  endpoint.pathname = endpoint.pathname.replace(/\/$/, '')
  endpoint.search = ''
  endpoint.hash = ''
  return endpoint.href.replace(/\/$/, '')
}

/** The raw config document; unreadable or malformed files read as empty. */
function readBridgeDocument(): unknown {
  try {
    return JSON.parse(readFileSync(configPath, 'utf8')) as unknown
  } catch {
    return {}
  }
}

function readBridgeConfig(): BridgeConfig {
  const parsed = readBridgeDocument()
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {}
  const endpoint = (parsed as BridgeConfig).contextEndpoint
  return typeof endpoint === 'string' ? { contextEndpoint: normalizeContextEndpoint(endpoint) } : {}
}

/**
 * Write one config change while preserving the rest of the document: other
 * keys (`lanAccess`) are hand-written and must survive an endpoint save.
 */
function writeBridgeConfig(config: BridgeConfig): void {
  const existing = readBridgeDocument()
  const document = typeof existing === 'object' && existing !== null && !Array.isArray(existing)
    ? { ...existing, ...config }
    : config
  mkdirSync(dirname(configPath), { recursive: true })
  const temporary = `${configPath}.${process.pid}.tmp`
  writeFileSync(temporary, `${JSON.stringify(document, null, 2)}\n`, { mode: 0o600 })
  renameSync(temporary, configPath)
}

let contextEndpoint = normalizeContextEndpoint(
  process.env.ANTON_CONTEXT_ENDPOINT ?? readBridgeConfig().contextEndpoint ?? 'http://127.0.0.1:8090',
)

/**
 * Optional LAN exposure. Parsed at startup so a half-configured door (enabled
 * without a token) fails here instead of binding every interface open.
 */
const lanAccess = readLanAccess(readBridgeDocument())

/** First candidate that exists on disk, else the last defined one. */
function firstDefined(candidates: readonly string[], exists: (candidate: string) => boolean = existsSync): string {
  return candidates.find(candidate => exists(candidate)) ?? candidates[candidates.length - 1] ?? ''
}

function defaultHarnessRoot(): string {
  return firstDefined([
    process.env.ANTON_DSH_ROOT,
    // This bridge lives in the Harness checkout: apps/anton-bridge/src → root.
    resolve(import.meta.dir, '..', '..', '..'),
    resolve(process.cwd(), '..', 'deepseek-harness'),
    resolve(process.cwd(), 'deepseek-harness'),
  ].filter((candidate): candidate is string => Boolean(candidate)))
}

const harnessRoot = defaultHarnessRoot()
const harnessEntry = process.env.ANTON_HARNESS_ENTRY ?? resolve(harnessRoot, 'apps', 'cli', 'lib', 'bin.js')

/**
 * Locate the memory-plugin package the harness profile links. Development
 * uses the sibling checkout; the packaged app ships it under Resources. The
 * memory service itself is a separate product — only this client plugin
 * belongs to the app.
 */
function defaultContextPluginRoot(): string | undefined {
  return firstDefined(
    [
      process.env.ANTON_CONTEXT_PLUGIN_ROOT,
      resolve(harnessRoot, '..', 'c0ntext', 'deepseek-harness-plugin'),
      resolve(process.cwd(), '..', 'c0ntext', 'deepseek-harness-plugin'),
      resolve(process.cwd(), 'c0ntext', 'deepseek-harness-plugin'),
    ].filter((candidate): candidate is string => Boolean(candidate)),
    candidate => existsSync(join(candidate, 'package.json')),
  )
}

const bundledContextPluginRoot = defaultContextPluginRoot() ?? resolve(harnessRoot, '..', 'c0ntext', 'deepseek-harness-plugin')
// Development and the packaged app use the same profile assembly. The app
// supplies Application Support paths; checkout development gets ~/.anton/dsh
// so it cannot accidentally mutate a developer's ordinary ~/.dsh profile.
const dshHome = process.env.ANTON_DSH_HOME ?? join(homedir(), '.anton', 'dsh')

/**
 * Resolve the memory-service API key for the harness process. The launching
 * environment wins; otherwise the key comes from the credentials document's
 * `refs` map (see {@link credentialRef}). The key is never logged.
 */
function resolveContextApiKey(): string {
  const existing = process.env.ANTON_CONTEXT_API_KEY?.trim()
  if (existing !== undefined && existing !== '') return existing
  try {
    return credentialRef(readFileSync(join(dshHome, '.credentials.yaml'), 'utf8'), 'ANTON_CONTEXT_API_KEY')
  } catch {
    // Absent or unreadable credentials file — the caller still launches the
    // harness; the service per-request rejection will surface the gap.
  }
  return ''
}

/**
 * The Anton profile patch body: the deployment overlay this app writes on
 * first launch (existing profiles keep whatever patch they already have).
 *
 * Memory policy is eviction-first: the plugin's evictor owns working-set
 * reduction and proactive compaction stays off, with the reactive overflow
 * recovery and manual `/compact` summarizing through a free OpenCode model
 * instead of the conversation's own paid route. Key semantics live in the
 * plugin's own schema documentation; this file only pins deployment values.
 */
function patchBody(): string {
  return [
    '- id: c0ntext-context',
    '  disabled: false',
    '  config:',
    '    endpoint: http://127.0.0.1:8090',
    '    endpointEnv: ANTON_CONTEXT_ENDPOINT',
    "    apiKey: ''",
    '    apiKeyEnv: ANTON_CONTEXT_API_KEY',
    '    projectId: c0ntext',
    '    tokenBudget: 1200',
    '    requestedZones: [goal, constraints, active_plan, active_tabs, focus_artifact, findings, next_actions, project_decisions, project_facts, project_investigations, episodes, investigations, agent_cases, hypotheses]',
    '    mirrorSession: true',
    '    # Dream distillation reuses the ongoing chat route (dreamProvider:',
    '    # current); background sweeps resolve the most recent session route.',
    '    dreamProvider: current',
    '    maxSurfaceRatio: 0.80',
    '    # Live toggle: Settings > General "Context evictor".',
    '    evictorEnabled: true',
    '    searchToolEnabled: true',
    '    imageFallbackEnabled: true',
    '    visionProvider: kimi-coding',
    '    visionModel: k3',
    '    visionMaxTokens: 1200',
    '- id: compaction-basic',
    '  config:',
    '    summarizationProvider: opencode-free',
    '    summarizationModel: nemotron-3.5-lightning-free',
    '',
  ].join('\n')
}

/**
 * The recovery profile: first-party bundles only — no memory plugin, no
 * profile-linked third-party plugins. Anything a bad plugin breaks, this
 * profile does not load, so it boots even when the main profile cannot.
 * The Swift watchdog relaunches the bridge with ANTON_DSH_PROFILE=recovery
 * after persistent harness failures; its web UI is where repair happens.
 */
function ensureRecoveryProfile(): void {
  const profileDir = join(dshHome, 'profiles', 'recovery')
  const manifestPath = join(profileDir, 'package.json')
  const patchPath = join(profileDir, 'cordis.patch.yml')
  mkdirSync(profileDir, { recursive: true })
  if (!existsSync(manifestPath)) {
    writeFileSync(manifestPath, `${JSON.stringify({
      name: 'anton-profile-recovery',
      private: true,
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app'] } },
    }, null, 2)}\n`)
  }
  if (!existsSync(patchPath)) {
    writeFileSync(patchPath, '[]\n')
  }
}

/**
 * The repair profile uses the one-shot headless runner over the base bundle.
 * The bridge owns its manifest and corrects stale generated bundle lists on
 * startup so an existing installation can run the automatic repair turn.
 */
function ensureRepairProfile(): void {
  const profileDir = join(dshHome, 'profiles', 'repair')
  const manifestPath = join(profileDir, 'package.json')
  const patchPath = join(profileDir, 'cordis.patch.yml')
  mkdirSync(profileDir, { recursive: true })
  const manifest = `${JSON.stringify({
    name: 'anton-profile-repair',
    private: true,
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless'] } },
  }, null, 2)}\n`
  if (!existsSync(manifestPath) || readFileSync(manifestPath, 'utf8') !== manifest) {
    writeFileSync(manifestPath, manifest)
  }
  if (!existsSync(patchPath)) {
    writeFileSync(patchPath, '[]\n')
  }
}

/**
 * Windows half of first-run provisioning: an `anton.cmd` wrapper in
 * `%APPDATA%\Anton\bin` (same home the launcher scripts use, so the CLI and
 * the app share one configuration tree). Bundle paths are baked in at
 * install time; a dev checkout running under Bun never lands here because
 * its executable is not `anton-bridge.exe`. Idempotent like the POSIX side:
 * an existing file without the Anton marker is never clobbered.
 */
function ensureWindowsLauncher(): void {
  const execPath = process.execPath
  if (basename(execPath).toLowerCase() !== 'anton-bridge.exe') return
  const distRoot = resolve(execPath, '..', '..')
  const marker = 'REM anton-launcher: managed'
  const script = [
    '@echo off',
    marker,
    'REM anton -- Anton CLI launcher (installed by the Anton app).',
    'setlocal',
    'REM One home: the terminal CLI shares Anton profiles, credentials, and',
    'REM settings -- no second configuration tree to maintain.',
    'if not defined DSH_HOME set "DSH_HOME=%APPDATA%\\Anton\\dsh"',
    'if defined DSH_ROOT if exist "%DSH_ROOT%\\apps\\cli\\lib\\bin.js" (',
    '  set "ROOT=%DSH_ROOT%"',
    ') else (',
    `  set "ROOT=${distRoot}\\deepseek-harness"`,
    ')',
    `set "NODE_BIN=${distRoot}\\node\\node.exe"`,
    'if not exist "%NODE_BIN%" set "NODE_BIN=node"',
    'where "%NODE_BIN%" >nul 2>nul',
    'if errorlevel 1 (',
    '  echo anton: no usable node runtime 1>&2',
    '  exit /b 1',
    ')',
    '"%NODE_BIN%" "%ROOT%\\apps\\cli\\lib\\bin.js" %*',
  ].join('\r\n')
  const appData = process.env.APPDATA
  if (appData === undefined || appData.length === 0) {
    console.warn('anton launcher install skipped: %APPDATA% is not set')
    return
  }
  const binDir = join(appData, 'Anton', 'bin')
  const launcher = join(binDir, 'anton.cmd')
  mkdirSync(binDir, { recursive: true })
  try {
    const existing = existsSync(launcher) ? readFileSync(launcher, 'utf8') : undefined
    if (existing !== undefined && !existing.includes(marker)) return
    if (existing === script) return
    writeFileSync(launcher, `${script}\r\n`)
    console.info(`Installed anton launcher at ${launcher}`)
    console.info(`Hint: add ${binDir} to PATH (setx PATH "%PATH%;${binDir}")`)
  } catch (error) {
    // A restricted environment never blocks the app itself.
    console.warn(`anton launcher install skipped: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * First-run provisioning: put the `anton` launcher on PATH
 * (~/.local/bin/anton) so the CLI is available from any terminal on a fresh
 * system. Only the packaged app installs it — a checkout developer runs
 * `pnpm anton` from source. The launcher embeds this bundle's absolute paths
 * (self-contained Node and CLI), preferring a $DSH_ROOT override or a dev
 * checkout when one exists, so an agent asked to repair the install always
 * reaches the same tree the app runs.
 *
 * A `dsh` launcher written by an earlier Anton version is removed when it
 * carries that version's marker: the fork names its CLI `anton`, and a stale
 * `dsh` command must not shadow the renamed one. A user-authored `dsh` file is
 * never touched. Idempotent: the launcher is replaced only when it differs.
 */
function ensureLauncher(): void {
  if (process.env.ANTON_INSTALL_CLI === 'false' || process.env.ANTON_INSTALL_DSH_LAUNCHER === 'false') return
  // Windows ships anton-bridge.exe, not an .app bundle: same first-run
  // promise through an `anton.cmd` wrapper. (No PATH mutation — the location
  // is logged; the in-app login button removes the CLI need most users over.)
  if (process.platform === 'win32') {
    ensureWindowsLauncher()
    return
  }
  // Bundle mode only: this bridge's own executable path names the app bundle
  // (.../Anton.app/Contents/Resources/bin). Path-derived, never a stat of the
  // bundle contents — sandboxed environments may deny stats inside .app
  // bundles and a false negative must not silently skip first-run setup.
  const execPath = process.execPath
  if (!execPath.includes('.app/Contents/')) return
  const resourcesRoot = resolve(execPath, '..', '..')
  const marker = '# anton-launcher: managed'
  const script = [
    '#!/bin/sh',
    marker,
    '# anton — Anton CLI launcher (installed by the Anton app).',
    '# Resolution: $DSH_ROOT override, a dev checkout if present, this app bundle.',
    'set -eu',
    // One home: the terminal CLI shares Anton's profiles, credentials, and
    // settings — no second configuration tree to maintain.
    'export DSH_HOME="${DSH_HOME:-$HOME/.anton/dsh}"',
    'NODE_BIN="$(command -v node || true)"',
    'REPO="$HOME/Development/Projects/ML/antoncode/deepseek-harness"',
    `BUNDLE="${resourcesRoot}"`,
    'if [ -n "${DSH_ROOT:-}" ] && [ -f "$DSH_ROOT/apps/cli/lib/bin.js" ]; then ROOT="$DSH_ROOT"',
    'elif [ -f "$REPO/apps/cli/lib/bin.js" ]; then ROOT="$REPO"',
    'elif [ -f "$BUNDLE/deepseek-harness/apps/cli/lib/bin.js" ]; then ROOT="$BUNDLE/deepseek-harness"',
    '  NODE_BIN="$BUNDLE/node/bin/node"',
    'else echo "anton: no harness found (set DSH_ROOT or reinstall Anton)" >&2; exit 1',
    'fi',
    'if [ -z "$NODE_BIN" ] || [ ! -x "$NODE_BIN" ]; then echo "anton: no usable node runtime" >&2; exit 1; fi',
    'exec "$NODE_BIN" "$ROOT/apps/cli/lib/bin.js" "$@"',
  ].join('\n')
  const binDir = join(homedir(), '.local', 'bin')
  const launcher = join(binDir, 'anton')
  mkdirSync(binDir, { recursive: true })
  try {
    removeStaleDshLauncher(binDir)
    const existing = existsSync(launcher) ? readFileSync(launcher, 'utf8') : undefined
    if (existing !== undefined && !existing.includes(marker)) return
    if (existing === script) return
    writeFileSync(launcher, `${script}\n`)
    chmodSync(launcher, 0o755)
    console.info(`Installed anton launcher at ${launcher}`)
    if (!(process.env.PATH ?? '').includes(binDir)) {
      console.info(`Hint: add ${binDir} to PATH (echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.zshrc)`)
    }
  } catch (error) {
    // A read-only home or restricted environment never blocks the app itself.
    console.warn(`anton launcher install skipped: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * Remove the `dsh` launcher an earlier Anton version installed, identified by
 * the marker it wrote. A file without that marker belongs to the user.
 * @param binDir - the user's launcher directory.
 */
function removeStaleDshLauncher(binDir: string): void {
  const legacy = join(binDir, 'dsh')
  if (!existsSync(legacy)) return
  if (!readFileSync(legacy, 'utf8').includes('# dsh-launcher: anton')) return
  unlinkSync(legacy)
  console.info(`Removed the retired dsh launcher at ${legacy}`)
}

/**
 * Mark an existing profile manifest as an ES module package so its local
 * plugins load without Node's CommonJS re-parse warning. User-added fields and
 * dependencies are preserved; only `type` is written.
 * @param manifestPath - the profile's package.json.
 */
function addProfileModuleType(manifestPath: string): void {
  try {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>
    if (manifest.type === 'module') return
    manifest.type = 'module'
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
  } catch (error) {
    // A hand-edited or unreadable manifest is the user's file: report it in
    // bridge.log and let the profile boot with its own resolution.
    console.warn(`anton profile manifest left unchanged: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * Desktop tools are one plugin file the app ships and every session of the
 * main profile loads: the browser driver and notification tools. Copying it
 * (rather than depending on a package) keeps the profile self-contained, and
 * refreshing it on each start means an app update reaches the running profile
 * at the next harness restart.
 * @param profileDir - the profile being provisioned.
 */
function ensureDesktopTools(profileDir: string): void {
  const source = firstDefined([
    ...process.env.ANTON_DESKTOP_TOOLS_PLUGIN === undefined ? [] : [process.env.ANTON_DESKTOP_TOOLS_PLUGIN],
    // Packaged app: Resources/plugins beside the bridge binary's Resources.
    ...process.execPath.includes('.app/Contents/')
      ? [resolve(process.execPath, '..', '..', 'plugins', 'anton-desktop-tools.js')]
      : [],
    // Checkout: `pnpm --filter @deepseek-ai/anton-bridge run build:tools`.
    resolve(import.meta.dir, '..', 'dist', 'anton-desktop-tools.js'),
  ].filter((candidate): candidate is string => Boolean(candidate)))
  if (!existsSync(source)) {
    console.warn(`anton desktop tools plugin missing at ${source}; browser and notification tools stay unregistered`)
    return
  }
  mkdirSync(join(profileDir, 'plugins'), { recursive: true })
  writeFileSync(join(profileDir, 'plugins', 'anton-desktop-tools.js'), readFileSync(source))
  const patchPath = join(profileDir, 'cordis.patch.yml')
  // A profile patch inserts rows; it cannot address a row that no bundle
  // declares. The managed block is rewritten in full on every start so an
  // older form (or a stale path) never survives an upgrade.
  const patch = existsSync(patchPath) ? readFileSync(patchPath, 'utf8') : ''
  const next = upsertDesktopToolsRow(patch)
  if (next !== patch) writeFileSync(patchPath, next)
}

/**
 * The headless one-shot profile in Anton's home: the product
 * `dsh --profile headless "task"` surface, provisioned beside the app's own
 * profiles so the terminal launcher and the app share one DSH_HOME.
 */
function ensureHeadlessProfile(): void {
  const profileDir = join(dshHome, 'profiles', 'headless')
  const manifestPath = join(profileDir, 'package.json')
  const patchPath = join(profileDir, 'cordis.patch.yml')
  mkdirSync(profileDir, { recursive: true })
  if (!existsSync(manifestPath)) {
    writeFileSync(manifestPath, `${JSON.stringify({
      name: 'anton-profile-headless',
      private: true,
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless'] } },
    }, null, 2)}\n`)
  }
  if (!existsSync(patchPath)) {
    writeFileSync(patchPath, '[]\n')
  }
}

function ensureBundledContextProfile(): void {
  if (!existsSync(bundledContextPluginRoot)) {
    throw new Error(`Bundled c0ntext plugin was not found at ${bundledContextPluginRoot}`)
  }

  ensureRecoveryProfile()
  ensureRepairProfile()
  ensureHeadlessProfile()
  for (const name of ['web', 'headless', 'recovery', 'repair', profile]) {
    removeObsoleteToolsRow(join(dshHome, 'profiles', name, 'cordis.patch.yml'))
  }
  ensureLauncher()
  if (profile === 'web') {
    ensureDesktopTools(join(dshHome, 'profiles', profile))
  }
  const profileDir = join(dshHome, 'profiles', profile)
  const manifestPath = join(profileDir, 'package.json')
  const patchPath = join(profileDir, 'cordis.patch.yml')
  const pluginLink = join(profileDir, 'node_modules', '@c0ntext', 'dsh-c0ntext')
  mkdirSync(dirname(pluginLink), { recursive: true })

  if (!existsSync(manifestPath)) {
    writeFileSync(manifestPath, `${JSON.stringify({
      name: `anton-profile-${profile}`,
      private: true,
      type: 'module',
      dependencies: { '@c0ntext/dsh-c0ntext': `file:${bundledContextPluginRoot}` },
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@c0ntext/dsh-c0ntext'] } },
    }, null, 2)}\n`)
  } else {
    // The profile's local plugins are ESM; without this Node re-parses each
    // one as CommonJS first and warns on every harness start.
    addProfileModuleType(manifestPath)
  }
  if (!existsSync(patchPath)) writeFileSync(patchPath, patchBody())
  try {
    if (lstatSync(pluginLink).isSymbolicLink()) {
      unlinkSync(pluginLink)
    } else {
      throw new Error(`Bundled profile path ${pluginLink} exists and is not a symlink`)
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  symlinkSync(bundledContextPluginRoot, pluginLink, 'junction')
}

async function requestHealth(url: string): Promise<boolean> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(1_500) })
    return response.ok
  } catch {
    return false
  }
}

/**
 * Whether Harness answers HTTP. Its index requires a session cookie, so an
 * unauthenticated probe receives 401 from a healthy process.
 * @returns true while Harness answers its index.
 */
async function harnessRunning(): Promise<boolean> {
  try {
    const response = await fetch(`${harnessUrl}/`, { signal: AbortSignal.timeout(1_500), redirect: 'manual' })
    return response.ok || response.status === 401
  } catch {
    return false
  }
}

/**
 * Pass Harness output through to the bridge log, recording the launch token
 * from its Web readiness URL.
 * @param stream - the Harness child's stdout.
 */
async function relayHarnessOutput(stream: ReadableStream<Uint8Array>): Promise<void> {
  const decoder = new TextDecoder()
  let pending = ''
  for await (const chunk of stream) {
    process.stdout.write(chunk)
    pending += decoder.decode(chunk, { stream: true })
    const lines = pending.split('\n')
    pending = lines.pop() ?? ''
    for (const line of lines) {
      const readyUrl = /^(?:anton|dsh) web: (https?:\/\/\S+)\s*$/.exec(line)?.[1]
      if (readyUrl === undefined) continue
      try {
        harnessLaunchToken = new URL(readyUrl).searchParams.get('token') ?? undefined
      } catch {
        // A malformed ready line leaves the previous token unset; the index then asks for one.
        harnessLaunchToken = undefined
      }
    }
  }
}

async function waitForHarness(timeoutMs = 30_000, child?: Bun.Subprocess): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (child?.exitCode !== null) return false
    if (await harnessRunning()) return true
    await Bun.sleep(250)
  }
  return false
}

/** Wait until the old child has stopped accepting HTTP requests before replacement. */
async function waitForHarnessStopped(timeoutMs = 10_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!(await harnessRunning())) return true
    await Bun.sleep(100)
  }
  return false
}

/** Run one externally requested lifecycle operation after the previous one has quiesced. */
async function withHarnessLifecycle<T>(operation: () => Promise<T>): Promise<T> {
  const previous = harnessLifecycle
  let release!: () => void
  harnessLifecycle = new Promise<void>((resolve) => { release = resolve })
  await previous
  try {
    return await operation()
  } finally {
    release()
  }
}

async function startHarness(): Promise<{ started: boolean; reused: boolean }> {
  if (await harnessRunning()) return { started: false, reused: true }
  if (harnessProcess && harnessProcess.exitCode === null) return { started: false, reused: false }

  if (!existsSync(harnessRoot)) {
    throw new Error(`DeepSeek Harness checkout was not found at ${harnessRoot}. Set ANTON_DSH_ROOT to its absolute path.`)
  }
  if (!existsSync(harnessEntry)) {
    throw new Error(`DeepSeek Harness entry was not found at ${harnessEntry}. Build the harness first (npm run build:lib:host) or set ANTON_HARNESS_ENTRY to its built CLI.`)
  }
  ensureBundledContextProfile()

  // Both launched profiles (web, recovery) compose the web-app bundle, whose
  // startup opens the default browser unless told not to; Anton's own window
  // owns the UI, so every harness (re)start would otherwise add a browser tab.
  const child = Bun.spawn(
    [nodeBinary, ...(harnessLoader === '' ? [] : ['--import', harnessLoader]), harnessEntry, '--profile', profile, '--port', String(harnessPort), '--no-open'],
    {
      cwd: harnessRoot,
      stdin: nativeConsentKey === undefined ? 'ignore' : 'pipe',
      stdout: 'pipe',
      stderr: 'inherit',
      env: {
        ...process.env,
        ANTON_NATIVE_CONSENT_STDIN: nativeConsentKey === undefined ? '' : '1',
        ANTON_CONTEXT_ENDPOINT: contextEndpoint,
        ANTON_CONTEXT_API_KEY: resolveContextApiKey(),
        ANTON_BRIDGE_PORT: String(bridgePort),
        ANTON_DESKTOP_TOOLS_CAPABILITY: desktopToolsCapability,
        DSH_HOME: dshHome,
        // The Console plugin reads its key login from this environment name;
        // an entry under the console route's own reference wins over the
        // stored workspace sign-in until it is removed.
        ...(storedCredentialRef(dshHome, 'OPENCODE_CONSOLE_TOKEN') === undefined ? {} : {
          [CONSOLE_KEY_ENV]: storedCredentialRef(dshHome, 'OPENCODE_CONSOLE_TOKEN'),
        }),
      },
    },
  )
  if (nativeConsentKey !== undefined && child.stdin) {
    child.stdin.write(nativeConsentKey + '\n')
    child.stdin.end()
  }
  harnessProcess = child
  harnessLaunchToken = undefined
  void relayHarnessOutput(child.stdout)
  void child.exited.then((exitCode) => {
    if (harnessProcess === child) {
      console.info(`DeepSeek Harness exited with status ${exitCode}`)
      harnessProcess = undefined
    }
  })

  if (!(await waitForHarness(30_000, child))) {
    child.kill('SIGTERM')
    await Promise.race([child.exited, Bun.sleep(5_000)])
    if (child.exitCode === null) child.kill('SIGKILL')
    await child.exited
    if (harnessProcess === child) harnessProcess = undefined
    throw new Error('DeepSeek Harness did not become ready within 30 seconds')
  }
  return { started: true, reused: false }
}

async function stopHarness(): Promise<void> {
  if (!harnessProcess || harnessProcess.exitCode !== null) {
    if (await harnessRunning()) {
      throw new Error('Harness is running, but it was not started by this bridge. Stop it from its owning process first.')
    }
    return
  }

  const child = harnessProcess
  child.kill('SIGTERM')
  await Promise.race([child.exited, Bun.sleep(5_000)])
  if (child.exitCode === null) child.kill('SIGKILL')
  await child.exited
  if (harnessProcess === child) harnessProcess = undefined
  // Process exit and socket shutdown are not observed at exactly the same
  // instant. Restart must not race the old listener and accidentally return
  // `reused`, leaving the Bridge with no managed child after the old process
  // finally exits.
  if (!(await waitForHarnessStopped())) {
    throw new Error('Harness did not stop accepting requests before restart')
  }
}

async function status() {
  const [harness, context] = await Promise.all([
    harnessRunning(),
    requestHealth(`${contextEndpoint}/health`),
  ])

  return {
    bridge: {
      status: 'ok',
      started_at: startedAt,
      url: bridgeUrl,
      listening_on: `${lanAccess.enabled ? '0.0.0.0' : '127.0.0.1'}:${bridgePort}`,
      lan_enabled: lanAccess.enabled,
    },
    harness: {
      running: harness,
      managed_by_bridge: Boolean(harnessProcess && harnessProcess.exitCode === null),
      pid: harnessProcess?.pid ?? null,
      url: harnessUrl,
      profile,
      root: harnessRoot,
      entry: harnessEntry,
    },
    context: {
      healthy: context,
      endpoint: contextEndpoint,
      configured_in: process.env.ANTON_CONTEXT_ENDPOINT === undefined ? configPath : 'ANTON_CONTEXT_ENDPOINT',
    },
    // A restart/stop waiting behind running work; null when none waits.
    pending_change: changeGate.pending() ?? null,
    // How the latest queued change ended (done, gave-up, failed, cancelled); null before any.
    last_change: changeGate.lastOutcome() ?? null,
  }
}

/** Asks the Harness what is running; the guard for every restart and stop. */
const readBusy = createBusyReader({ harnessUrl, launchToken: () => harnessLaunchToken, running: harnessRunning })

/** Runs a restart or stop at once when nothing runs; otherwise queues it behind running work. */
const changeGate = new HarnessChangeGate({
  read: readBusy,
  pollMs: 5_000,
  log: message => console.info(`Anton Bridge: ${message}`),
  notify: (title, body) => {
    pendingNotifications.push({ id: `change-${Date.now()}`, title: title.slice(0, 200), body: body.slice(0, 2000) })
    if (pendingNotifications.length > 20) pendingNotifications.splice(0, pendingNotifications.length - 20)
  },
})

/**
 * Answer a gated restart or stop: the change's own result, a `202` while it
 * waits behind running work, or a `409` naming what runs and how to force.
 * @param result - what the gate did.
 * @param ran - the response for a change that ran.
 * @returns the HTTP response.
 */
async function gateResponse<T extends Record<string, unknown>>(
  result: GateResult<T>,
  ran: (value: T) => Promise<Response>,
): Promise<Response> {
  if (result.kind === 'ran') return await ran(result.value)
  if (result.kind === 'waiting') {
    return json({
      status: 'waiting',
      pending_change: result.pending,
      hint: 'The change runs by itself once nothing is running, or gives up at the deadline. '
        + 'POST /bridge/api/harness/pending/cancel drops it; repeat the request with force=true to proceed now.',
    }, { status: 202 })
  }
  return json({
    error: result.reason === 'busy' ? 'harness_busy' : 'harness_busy_unknown',
    detail: result.detail,
    ...result.report === undefined ? {} : { report: result.report },
    hint: 'Pass force=true to proceed anyway, or waitMs=<n> to wait for the work to finish.',
  }, { status: 409 })
}

/**
 * Compact answer to "is anything running?" for callers that gate their own
 * actions on it, such as the app installer. `busy` is null when the Harness
 * runs but could not say.
 * @param read - one busy read.
 * @returns the JSON body.
 */
function busySummary(read: BusyRead): Record<string, unknown> {
  if (read.kind === 'report') return { busy: read.report.busy, read: read.kind, ...read.report }
  if (read.kind === 'unavailable') return { busy: null, read: read.kind, reason: read.reason }
  return { busy: false, read: read.kind }
}

/**
 * Restart the Harness process this bridge manages. The primary deployment
 * loop for code changes: rebuild, POST here from a terminal or an agent
 * tool, and the fresh process loads the new bundles. A harness that is
 * externally managed (not started by this bridge) is refused — the owner
 * must restart it — while a stopped harness is simply started.
 */
async function restartHarness(): Promise<{ restarted: boolean; reused: boolean }> {
  const wasRunning = await harnessRunning()
  const isManaged = Boolean(harnessProcess && harnessProcess.exitCode === null)
  if (wasRunning && !isManaged) {
    throw new Error('Harness is externally managed. Restart it from its owning process.')
  }
  if (wasRunning) await stopHarness()
  await startHarness()
  return { restarted: wasRunning, reused: wasRunning }
}

/** Persist a new default endpoint and restart only the Harness process we own. */
async function configureContextEndpoint(value: unknown): Promise<{ endpoint: string; restartedHarness: boolean }> {
  if (typeof value !== 'string') throw new Error('contextEndpoint must be a string')
  const nextEndpoint = normalizeContextEndpoint(value)
  const harnessWasRunning = await harnessRunning()
  const harnessIsManaged = Boolean(harnessProcess && harnessProcess.exitCode === null)
  if (harnessWasRunning && !harnessIsManaged) {
    throw new Error('Harness is externally managed. Stop it first, then change the c0ntext endpoint.')
  }

  contextEndpoint = nextEndpoint
  writeBridgeConfig({ contextEndpoint })
  if (!harnessWasRunning) return { endpoint: contextEndpoint, restartedHarness: false }

  await stopHarness()
  await startHarness()
  return { endpoint: contextEndpoint, restartedHarness: true }
}

function json(payload: unknown, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers)
  headers.set('content-type', 'application/json; charset=utf-8')
  headers.set('cache-control', 'no-store')
  return Response.json(payload, { ...init, headers })
}

function sameOrigin(request: Request): boolean {
  const origin = request.headers.get('origin')
  return origin === null || origin === new URL(request.url).origin
}

/**
 * Loopback control requests without a browser behind them: curl and agent
 * tool calls send no Origin header, so the browser-CSRF fence must not
 * apply — there is no victim site to forge from. Any PRESENT Origin still
 * has to match, keeping every browser path exactly as fenced as before.
 */
function loopbackControlAllowed(request: Request): boolean {
  return request.headers.get('origin') === null && sameOrigin(request)
}

/** Require the per-launch capability on privileged isolated-browser endpoints. */
function desktopBrowserAllowed(request: Request): boolean {
  if (!loopbackControlAllowed(request)) return false
  const supplied = request.headers.get('authorization')?.replace(/^Bearer /u, '') ?? ''
  const expected = Buffer.from(desktopToolsCapability)
  const actual = Buffer.from(supplied)
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

/**
 * Read a LAN gate decision as a terminal response, or undefined to continue.
 * Desktop paths (the control page and every control API) never leave this
 * machine: a remote client that proved the token still gets the app only.
 */
function lanRefusal(request: Request, pathname: string, peerAddress: string | undefined): Response | undefined {
  const decision = lanDecision(request, lanAccess, peerAddress)
  if (decision.kind === 'challenge') return lanChallengeResponse(request, lanAccess)
  if (decision.kind === 'granted') {
    return isDesktopPath(pathname) ? new Response('Not found', { status: 404 }) : undefined
  }
  if (decision.kind === 'denied') {
    // Access off: an unknown authority, exactly as before LAN support existed.
    // Access on: the door is real, so name what opens it instead of a bare 404.
    if (!lanAccess.enabled) return new Response('Not found', { status: 404 })
    return new Response(
      'LAN access requires the token: open this address once with ?token=<ANTON_BRIDGE_LAN_TOKEN>\n',
      { status: 401, headers: { 'cache-control': 'no-store' } },
    )
  }
  return undefined
}

function controlPage(): Response {
  return new Response(`<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Anton Bridge</title>
<style>body{font:16px system-ui,sans-serif;background:#10141d;color:#e9edf5;margin:0;padding:3rem;max-width:56rem}h1{margin-top:0}code{background:#1b2330;padding:.18rem .35rem;border-radius:.25rem}button,a{display:inline-block;background:#7c5cff;color:#fff;border:0;border-radius:.4rem;padding:.65rem .9rem;margin:.25rem .4rem .25rem 0;font:inherit;text-decoration:none;cursor:pointer}button.secondary{background:#334155}pre{background:#151b25;padding:1rem;border-radius:.5rem;overflow:auto}.bad{color:#ff9b9b}.good{color:#9ce6b0}</style>
<h1>Anton Bridge</h1><p>Local control plane for DeepSeek Harness.</p>
<p><a href="/">Open Harness</a><button id="start">Start Harness</button><button class="secondary" id="stop">Stop Harness</button></p>
<p><label>c0ntext endpoint <input id="endpoint" type="url" size="42" placeholder="http://127.0.0.1:8090"></label> <button class="secondary" id="saveEndpoint">Apply endpoint</button></p>
<pre id="status">Loading status…</pre>
<script>
const status = document.querySelector('#status');
const endpoint = document.querySelector('#endpoint');
async function refresh(){const r=await fetch('/bridge/api/status'); const s=await r.json(); status.textContent=JSON.stringify(s,null,2); endpoint.value=s.context.endpoint;}
async function action(path){let r=await fetch(path,{method:'POST'}); let body=await r.json(); if(r.status===409&&body.report&&confirm((body.detail||'Work is running')+'. Force it anyway?')){r=await fetch(path+'?force=true',{method:'POST'}); body=await r.json();} if(r.status===202)alert('Waiting: '+(body.pending_change&&body.pending_change.waitingOn)); else if(!r.ok) alert([body.error,body.detail].filter(Boolean).join(': ') || 'Request failed'); await refresh();}
document.querySelector('#start').onclick=()=>action('/bridge/api/harness/start');
document.querySelector('#stop').onclick=()=>action('/bridge/api/harness/stop');
document.querySelector('#saveEndpoint').onclick=async()=>{const r=await fetch('/bridge/api/context/config',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({contextEndpoint:endpoint.value})});const body=await r.json();if(!r.ok)alert(body.error||'Request failed');await refresh();};
refresh(); setInterval(refresh,3000);
</script></html>`, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } })
}

async function proxyHarness(request: Request): Promise<Response> {
  try {
    const requestUrl = new URL(request.url)
    const target = new URL(`${requestUrl.pathname}${requestUrl.search}`, harnessUrl)
    const headers = new Headers(request.headers)
    headers.delete('host')
    headers.delete('connection')
    signForwardedMailRequest(request, target, headers,
      nativeConsentKey === undefined ? undefined : Buffer.from(nativeConsentKey, 'base64'), bridgePort)
    // Harness deliberately fences its local API to same-origin browser calls.
    // The bridge is the trusted loopback boundary, so translate its public
    // origin back to the private upstream origin rather than leaking the
    // browser-facing hostname to Harness.
    if (headers.has('origin')) headers.set('origin', harnessUrl)
    const referer = headers.get('referer')
    if (referer !== null) {
      try {
        const refererUrl = new URL(referer)
        headers.set('referer', new URL(`${refererUrl.pathname}${refererUrl.search}`, harnessUrl).href)
      } catch {
        headers.delete('referer')
      }
    }
    let response = await fetch(target, {
      method: request.method,
      headers,
      body: request.method === 'GET' || request.method === 'HEAD' ? undefined : request.body,
      redirect: 'manual',
    })
    // An index visit Harness refuses (no session cookie, or one for another
    // Harness process or port: cookies on 127.0.0.1 are shared across ports)
    // is retried once with this process's launch token. Harness answers with
    // its cookie and a relative redirect, so the browser stays on the bridge.
    if (response.status === 401 && request.method === 'GET' && requestUrl.pathname === '/'
      && !requestUrl.searchParams.has('token') && harnessLaunchToken !== undefined) {
      target.searchParams.set('token', harnessLaunchToken)
      response = await fetch(target, { method: 'GET', headers, redirect: 'manual' })
    }
    const responseHeaders = new Headers(response.headers)
    responseHeaders.delete('connection')
    // fetch() hands over a decoded body; Harness compresses its responses, so
    // its encoding and length headers no longer describe the bytes relayed.
    responseHeaders.delete('content-encoding')
    responseHeaders.delete('content-length')
    return new Response(response.body, { status: response.status, headers: responseHeaders })
  } catch {
    return new Response('DeepSeek Harness is unavailable. Open /bridge and start it.', { status: 503 })
  }
}

/**
 * Whether a request asks to open a WebSocket. Harness registers its upgrade
 * routes at runtime (the Remote gateway's `/api/remote.mux`, opt-in plugin
 * channels), so the bridge relays every upgrade instead of naming paths.
 * @param request - the browser request.
 * @returns true for a WebSocket upgrade request.
 */
function isDownlink(request: Request): boolean {
  return request.headers.get('upgrade')?.toLowerCase() === 'websocket'
}

function relayDownlink(socket: Bun.ServerWebSocket<BridgeSocketData>): void {
  const target = new URL(socket.data.downlink, harnessWebSocketUrl)
  // DeepSeek Harness accepts downlinks only from the same trusted loopback
  // authority. The browser sees antoncode.localhost, while this relay safely
  // establishes the corresponding private connection to Harness.
  const upstream = new WebSocket(target, {
    headers: { origin: harnessUrl, ...(socket.data.cookie === undefined ? {} : { cookie: socket.data.cookie }) },
  })
  socket.data.upstream = upstream

  upstream.addEventListener('open', () => {
    for (const message of socket.data.pending) upstream.send(message)
    socket.data.pending = []
  })
  upstream.addEventListener('message', (event) => {
    if (socket.readyState === WebSocket.OPEN) socket.send(event.data)
  })
  upstream.addEventListener('close', (event) => {
    if (socket.readyState === WebSocket.OPEN) socket.close(event.code || 1000, event.reason)
  })
  upstream.addEventListener('error', () => {
    if (socket.readyState === WebSocket.OPEN) socket.close(1011, 'Harness event stream unavailable')
  })
}

/**
 * Start the Bridge's own HTTP/WS listener, tolerating the brief `EADDRINUSE`
 * window a relaunch races into: an in-place bundle swap or app restart spawns
 * this new process while the previous Anton Bridge instance is still
 * releasing port {@link bridgePort}. A few short retries ride out that
 * teardown instead of crashing the whole app into recovery mode for a purely
 * transient listener handoff. Any other bind failure, or `EADDRINUSE` that
 * outlasts every attempt (a genuinely different process holds the port),
 * still throws.
 * @param start - thunk performing the synchronous `Bun.serve` call.
 * @param attempts - total bind attempts before giving up.
 * @param delayMs - wait between attempts.
 * @returns the bound server once `start` succeeds.
 */
async function serveWithPortRetry<T>(start: () => T, attempts = 10, delayMs = 500): Promise<T> {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return start()
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code
      if (code !== 'EADDRINUSE' || attempt === attempts) throw error
      console.warn(`Anton Bridge port ${bridgePort} is still in use (attempt ${attempt}/${attempts}); a prior instance is likely still exiting after a relaunch. Retrying in ${delayMs}ms...`)
      await Bun.sleep(delayMs)
    }
  }
  throw new Error('unreachable')
}

const server = await serveWithPortRetry(() => Bun.serve<BridgeSocketData>({
  hostname: lanAccess.enabled ? '0.0.0.0' : '127.0.0.1',
  port: bridgePort,
  // Harness keeps its event downlinks open for the lifetime of a page.
  idleTimeout: 255,
  async fetch(request, server) {
    const { pathname, search } = new URL(request.url)
    const refusal = lanRefusal(request, pathname, server.requestIP(request)?.address)
    if (refusal !== undefined) return refusal

    if (isDownlink(request)) {
      if (!sameOrigin(request)) return new Response('cross-origin request rejected', { status: 403 })
      const data: BridgeSocketData = { downlink: `${pathname}${search}`, cookie: request.headers.get('cookie') ?? undefined, pending: [] }
      if (server.upgrade(request, { data })) return undefined
      return new Response('WebSocket upgrade failed', { status: 400 })
    }

    if (pathname === '/bridge' || pathname === '/bridge/') return controlPage()
    if (pathname === '/bridge/api/mail/challenge') {
      if (request.method !== 'POST') return new Response('method not allowed', { status: 405 })
      const contentLength = request.headers.get('content-length')
      if (!contentLength || !/^[1-9][0-9]{0,3}$/.test(contentLength) || Number(contentLength) > 2048) {
        return new Response('invalid challenge', { status: 400 })
      }
      try {
        const payload: unknown = await request.json()
        return nativeChallenges.accept(payload) ? json({ queued: true }) : json({ error: 'invalid_challenge' }, { status: 403 })
      } catch { return json({ error: 'invalid_challenge' }, { status: 400 }) }
    }
    if (pathname === '/bridge/api/mail/native-pending') {
      if (request.method !== 'GET') return new Response('method not allowed', { status: 405 })
      const time = request.headers.get('x-anton-mail-time') ?? ''
      const nonce = request.headers.get('x-anton-mail-nonce') ?? ''
      const mac = request.headers.get('x-anton-mail-mac') ?? ''
      const challenge = nativeChallenges.takeNative(time, nonce, mac)
      // Invalid proofs and empty inboxes have identical responses; neither
      // leaks a challenge to the browser or an origin-less loopback caller.
      return challenge === undefined ? new Response(null, { status: 204 }) : json(challenge)
    }
    if (pathname === '/bridge/api/status' && request.method === 'GET') return json(await status())
    // One-shot engine-restart flag. The Mac app owns the engine Process; it
    // polls this and restarts only the engine. The flag clears once observed.
    if (pathname === '/bridge/api/engine/restart-requested' && request.method === 'GET') {
      const requested = engineRestartRequested
      engineRestartRequested = false
      return json({ requested })
    }
    if (pathname === '/bridge/api/engine/restart' && request.method === 'POST') {
      if (!loopbackControlAllowed(request)) return json({ error: 'cross_origin_request_rejected' }, { status: 403 })
      engineRestartRequested = true
      return json({ requested: true })
    }
    if (pathname === '/bridge/api/recovery/state' && request.method === 'GET') {
      if (!sameOrigin(request)) return json({ error: 'cross_origin_request_rejected' }, { status: 403 })
      return json({ profile, repair: repairStatus })
    }

    if (pathname === '/bridge/api/context/config' && request.method === 'POST') {
      if (!sameOrigin(request)) return json({ error: 'cross_origin_request_rejected' }, { status: 403 })
      try {
        const payload: unknown = await request.json()
        const contextEndpoint = typeof payload === 'object' && payload !== null
          ? (payload as { contextEndpoint?: unknown }).contextEndpoint
          : undefined
        // Validate before gating: a change that waits must not fail later on a bad value.
        if (typeof contextEndpoint !== 'string') throw new Error('contextEndpoint must be a string')
        normalizeContextEndpoint(contextEndpoint)
        const result = await changeGate.request(
          'context-endpoint', () => withHarnessLifecycle(() => configureContextEndpoint(contextEndpoint)),
          parseGateOptions(new URL(request.url).searchParams),
        )
        return await gateResponse(result, async value => json({ ...value, status: await status() }))
      } catch (error) {
        return json({ error: error instanceof Error ? error.message : 'unable_to_configure_context_endpoint' }, { status: 400 })
      }
    }

    if (pathname === '/bridge/api/harness/start' && request.method === 'POST') {
      // Lifecycle controls accept origin-less loopback callers (curl, agent
      // tools); a browser-supplied Origin must still match exactly.
      if (!sameOrigin(request)) return json({ error: 'cross_origin_request_rejected' }, { status: 403 })
      try {
        return json({ ...(await withHarnessLifecycle(startHarness)), status: await status() })
      } catch (error) {
        return json({ error: error instanceof Error ? error.message : 'unable_to_start_harness' }, { status: 503 })
      }
    }

    if (pathname === '/bridge/api/harness/restart' && request.method === 'POST') {
      if (!loopbackControlAllowed(request)) return json({ error: 'cross_origin_request_rejected' }, { status: 403 })
      try {
        const result = await changeGate.request(
          'restart', () => withHarnessLifecycle(restartHarness), parseGateOptions(new URL(request.url).searchParams),
        )
        return await gateResponse(result, async value => json({ ...value, status: await status() }))
      } catch (error) {
        return json({ error: error instanceof Error ? error.message : 'unable_to_restart_harness' }, { status: 503 })
      }
    }

    if (pathname === '/bridge/api/harness/stop' && request.method === 'POST') {
      if (!sameOrigin(request)) return json({ error: 'cross_origin_request_rejected' }, { status: 403 })
      try {
        const result = await changeGate.request(
          'stop', () => withHarnessLifecycle(async () => { await stopHarness(); return { stopped: true } }),
          parseGateOptions(new URL(request.url).searchParams),
        )
        return await gateResponse(result, async value => json({ ...value, status: await status() }))
      } catch (error) {
        return json({ error: error instanceof Error ? error.message : 'unable_to_stop_harness' }, { status: 409 })
      }
    }

    if (pathname === '/bridge/api/harness/pending/cancel' && request.method === 'POST') {
      if (!loopbackControlAllowed(request)) return json({ error: 'cross_origin_request_rejected' }, { status: 403 })
      return json({ cancelled: changeGate.cancel(), status: await status() })
    }

    if (pathname === '/bridge/api/busy' && request.method === 'GET') {
      // Read-only: what a restart would kill. The installer polls this before it quits the app.
      const caller = new URL(request.url).searchParams.get('caller')
      return json(busySummary(await readBusy(caller === null || caller === '' ? undefined : caller)))
    }

    if (pathname === '/bridge/api/notify' && request.method === 'POST') {
      // Notification inbox: any loopback caller (the agent's `notify` tool)
      // may enqueue a notification; the Mac app polls, delivers it through
      // UNUserNotificationCenter, and acks. Queue is small and bounded so a
      // chatty agent cannot flood the notification center.
      if (!loopbackControlAllowed(request)) return json({ error: 'cross_origin_request_rejected' }, { status: 403 })
      try {
        const payload: unknown = await request.json()
        const body = typeof payload === 'object' && payload !== null ? (payload as Record<string, unknown>) : {}
        const text = typeof body.body === 'string' ? body.body.slice(0, 2000) : ''
        if (text === '') return json({ error: 'body_required' }, { status: 400 })
        const title = typeof body.title === 'string' && body.title !== '' ? body.title.slice(0, 200) : 'Anton'
        const id = `notify-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
        pendingNotifications.push({ id, title, body: text, backgroundOnly: body.backgroundOnly === true })
        if (pendingNotifications.length > 20) pendingNotifications.splice(0, pendingNotifications.length - 20)
        return json({ id, queued: true })
      } catch {
        return json({ error: 'invalid_json' }, { status: 400 })
      }
    }

    if (pathname === '/bridge/api/notify/pending' && request.method === 'GET') {
      return json({ notifications: pendingNotifications })
    }

    if (pathname === '/bridge/api/notify/ack' && request.method === 'POST') {
      if (!loopbackControlAllowed(request)) return json({ error: 'cross_origin_request_rejected' }, { status: 403 })
      try {
        const payload: unknown = await request.json()
        const ids = typeof payload === 'object' && payload !== null && Array.isArray((payload as { ids?: unknown }).ids)
          ? (payload as { ids: unknown[] }).ids.filter((id): id is string => typeof id === 'string')
          : []
        const idSet = new Set(ids)
        for (let i = pendingNotifications.length - 1; i >= 0; i -= 1) {
          if (idSet.has(pendingNotifications[i].id)) pendingNotifications.splice(i, 1)
        }
        return json({ acked: ids.length })
      } catch {
        return json({ error: 'invalid_json' }, { status: 400 })
      }
    }

    if (pathname === '/bridge/api/chrome/tabs' && request.method === 'GET') {
      if (!desktopBrowserAllowed(request)) return json({ error: 'browser_capability_required' }, { status: 403 })
      try {
        const owner = new URL(request.url).searchParams.get('owner') ?? undefined
        return json({ tabs: await getChromeManager().listTabs(owner) })
      } catch (error) {
        return json({ error: error instanceof Error ? error.message : 'chrome_tabs_failed' }, { status: 500 })
      }
    }

    if (pathname === '/bridge/api/chrome/open' && request.method === 'POST') {
      if (!desktopBrowserAllowed(request)) return json({ error: 'browser_capability_required' }, { status: 403 })
      try {
        const payload: unknown = await request.json()
        const body = typeof payload === 'object' && payload !== null ? (payload as Record<string, unknown>) : {}
        const rawUrl = typeof body.url === 'string' ? body.url.trim() : ''
        if (rawUrl === '') return json({ error: 'url_required' }, { status: 400 })
        const parsed = URL.parse(rawUrl) ?? URL.parse(`https://${rawUrl}`)
        if (parsed === null || (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')) return json({ error: 'url_must_be_http' }, { status: 400 })
        const owner = typeof body.owner === 'string' && body.owner !== '' ? body.owner : undefined
        // Reuse navigates the shared active tab, so it is only available without an owner.
        const reuse = body.reuse === true && owner === undefined
        const { tabId, title } = await getChromeManager().openUrl(parsed.href, reuse, owner)
        return json({ ok: true, tabId, title })
      } catch (error) {
        return json({ error: error instanceof Error ? error.message : 'chrome_open_failed' }, { status: 500 })
      }
    }

    if (pathname === '/bridge/api/chrome/read' && request.method === 'GET') {
      // Ask tier: reading the agent profile's own tab is read-only.
      if (!desktopBrowserAllowed(request)) return json({ error: 'browser_capability_required' }, { status: 403 })
      try {
        const query = new URL(request.url).searchParams
        const tabId = query.get('tabId') ?? undefined
        const owner = query.get('owner') ?? undefined
        if (tabId !== undefined) getChromeManager().assertTabOwner(tabId, owner)
        return json(await getChromeManager().readTab(tabId))
      } catch (error) {
        return json({ error: error instanceof Error ? error.message : 'chrome_read_failed' }, { status: 500 })
      }
    }

    if (pathname === '/bridge/api/chrome/navigate' && request.method === 'POST') {
      if (!desktopBrowserAllowed(request)) return json({ error: 'browser_capability_required' }, { status: 403 })
      try {
        const payload: unknown = await request.json()
        const body = typeof payload === 'object' && payload !== null ? (payload as Record<string, unknown>) : {}
        const tabId = typeof body.tabId === 'string' ? body.tabId : ''
        const owner = typeof body.owner === 'string' ? body.owner : undefined
        const parsed = typeof body.url === 'string' ? URL.parse(body.url) : null
        if (tabId === '') return json({ error: 'tab_id_required' }, { status: 400 })
        if (parsed === null || (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')) return json({ error: 'url_must_be_http' }, { status: 400 })
        getChromeManager().assertTabOwner(tabId, owner)
        return json(await getChromeManager().runTabExclusive(tabId, () => getChromeManager().navigateTab(tabId, parsed.href)))
      } catch (error) {
        return json({ error: error instanceof Error ? error.message : 'chrome_navigate_failed' }, { status: 500 })
      }
    }

    if (pathname === '/bridge/api/chrome/close' && request.method === 'POST') {
      if (!desktopBrowserAllowed(request)) return json({ error: 'browser_capability_required' }, { status: 403 })
      try {
        const payload: unknown = await request.json()
        const body = typeof payload === 'object' && payload !== null ? (payload as Record<string, unknown>) : {}
        const tabId = typeof body.tabId === 'string' ? body.tabId : ''
        const owner = typeof body.owner === 'string' ? body.owner : undefined
        if (tabId === '') return json({ error: 'tab_id_required' }, { status: 400 })
        getChromeManager().assertTabOwner(tabId, owner)
        await getChromeManager().runTabExclusive(tabId, () => getChromeManager().closeTab(tabId))
        return json({ closed: true, tabId })
      } catch (error) {
        return json({ error: error instanceof Error ? error.message : 'chrome_close_failed' }, { status: 500 })
      }
    }

    if (pathname === '/bridge/api/chrome/act' && request.method === 'POST') {
      if (!desktopBrowserAllowed(request)) return json({ error: 'browser_capability_required' }, { status: 403 })
      try {
        const payload: unknown = await request.json()
        const body = typeof payload === 'object' && payload !== null ? (payload as Record<string, unknown>) : {}
        const action = body.action === 'fill' ? 'fill' : body.action === 'click' ? 'click' : ''
        if (action === '') return json({ error: 'action_must_be_fill_or_click' }, { status: 400 })
        const selector = typeof body.selector === 'string' ? body.selector.trim().slice(0, 300) : ''
        if (selector === '') return json({ error: 'selector_required' }, { status: 400 })
        const value = typeof body.value === 'string' ? body.value.slice(0, 2000) : undefined
        if (action === 'fill' && value === undefined) return json({ error: 'value_required_for_fill' }, { status: 400 })
        const pageTitle = typeof body.pageTitle === 'string' ? body.pageTitle.slice(0, 200) : ''
        const tabId = typeof body.tabId === 'string' ? body.tabId : undefined
        const owner = typeof body.owner === 'string' ? body.owner : undefined
        if (tabId !== undefined) getChromeManager().assertTabOwner(tabId, owner)
        const act = { action, selector, pageTitle, ...value === undefined ? {} : { value } }
        const output = tabId === undefined
          ? await getChromeManager().performAct(act)
          : await getChromeManager().runTabExclusive(tabId, () => getChromeManager().performAct(act, tabId))
        return json({ output })
      } catch (error) {
        return json({ error: error instanceof Error ? error.message : 'chrome_act_failed' }, { status: 500 })
      }
    }

    return proxyHarness(request)
  },
  websocket: {
    idleTimeout: 255,
    open: relayDownlink,
    // Harness's Remote channel (/api/remote.mux) carries requests in both
    // directions; messages that arrive before the upstream connection opens
    // are held and sent in order once it does.
    message(socket, message) {
      const upstream = socket.data.upstream
      if (upstream?.readyState === WebSocket.OPEN) upstream.send(message)
      else if (upstream?.readyState === WebSocket.CONNECTING) socket.data.pending.push(message)
      else socket.close(1011, 'Harness channel unavailable')
    },
    close(socket) {
      const upstream = socket.data.upstream
      if (upstream && (upstream.readyState === WebSocket.CONNECTING || upstream.readyState === WebSocket.OPEN)) {
        upstream.close()
      }
    },
  },
}))

console.info(`Anton Bridge listening at ${bridgeUrl}`)
console.info(`Local controls: ${bridgeUrl}/bridge`)

// The desktop tools plugin is rewritten into each profile by
// ensureDesktopTools, so a change to this file takes effect on the next
// harness start. See startHarness.

/**
 * Notification inbox: the agent's `notify` tool enqueues here, the Mac app
 * polls /bridge/api/notify/pending, delivers through UNUserNotificationCenter,
 * and acks by id. Bounded — see the route handlers above.
 */
interface PendingNotification { id: string; title: string; body: string; backgroundOnly?: boolean }
const pendingNotifications: PendingNotification[] = []

/**
 * The automatic repair turn, driven only while the recovery profile carries
 * the surface. One bounded one-shot agent run per recovery entry: diagnose
 * the recorded boot failure, fix the source checkout, rebuild, and swap the
 * app bundle in place. Output lands in bridge.log beside the failure it
 * answers. ANTON_AUTO_REPAIR=false disables the run; the recovery web UI
 * stays available for manual repair either way.
 */
let repairStatus: 'off' | 'running' | 'done' | 'failed' = 'off'
let repairProcess: Bun.Subprocess | undefined

function launchRepairRun(): void {
  if (repairProcess !== undefined || repairStatus === 'running') return
  // Source checkout: the app bundle sits at <repo>/dist/Anton.app, so the
  // repo root is three levels above the bundled harness tree.
  const sourceRoot = resolve(harnessRoot, '..', '..', '..')
  const task = [
    'Anton crashed out of its main profile and is running in recovery mode; you are its built-in repair agent.',
    `1. Read the last 300 lines of ${join(homedir(), 'Library', 'Application Support', 'Anton', 'bridge.log')} and identify the harness boot failure (loader entry, plugin error, or missing file).`,
    `2. Fix the root cause in the source checkout${existsSync(join(sourceRoot, 'package.json')) ? ` at ${sourceRoot}` : ''} — the failing plugin may live in the main repo or a sibling checkout (mail-plugin, c0ntext/deepseek-harness-plugin). Keep changes minimal.`,
    '3. Rebuild what you changed (pnpm run build in the changed checkout), then rebuild and swap the app in place: cd to the deepseek-harness repo and run ANTON_IN_PLACE_SWAP=1 pnpm run anton:build:macos.',
    `4. Write a short diagnosis and outcome to ${join(homedir(), 'Library', 'Application Support', 'Anton', 'repair-result.md')}.`,
    'If the failure is beyond a code fix, write the diagnosis and stop.',
  ].join('\n')
  repairStatus = 'running'
  console.info('Recovery: starting automatic repair turn')
  const child = Bun.spawn([nodeBinary, harnessEntry, '--profile', 'repair', task], {
    cwd: harnessRoot,
    stdin: 'ignore', stdout: 'inherit', stderr: 'inherit',
    env: {
      ...process.env,
      ANTON_CONTEXT_ENDPOINT: contextEndpoint,
      ANTON_CONTEXT_API_KEY: resolveContextApiKey(),
      DSH_HOME: dshHome,
    },
  })
  repairProcess = child
  void child.exited.then((exitCode) => {
    repairProcess = undefined
    repairStatus = exitCode === 0 ? 'done' : 'failed'
    console.info(`Recovery: repair turn exited with status ${exitCode} (${repairStatus})`)
  })
}

if (autoStart) {
  void startHarness().then((result) => {
    console.info(result.reused ? 'Using an already-running DeepSeek Harness instance' : 'DeepSeek Harness started by Anton Bridge')
    if (profile === 'recovery' && process.env.ANTON_AUTO_REPAIR !== 'false') launchRepairRun()
  }).catch(error => console.error(error))
}

const stopBonjour = startBonjour({
  enabled: process.platform === 'darwin' && process.env.ANTON_BRIDGE_BONJOUR === 'true',
  lanEnabled: lanAccess.enabled,
  port: server.port,
  launch(port) {
    const helper = join(dirname(process.execPath), 'anton-bonjour-publisher')
    const child = Bun.spawn([helper, String(port)], { env: {}, stdin: 'pipe', stdout: 'ignore', stderr: 'inherit' })
    void child.exited.then((code) => {
      if (code !== 0) console.warn(`Anton Bonjour publisher exited with status ${code}; manual LAN access remains available`)
    }).catch(error => console.warn('Anton Bonjour publisher failed:', error))
    return { close: () => stopBonjourProcess(child) }
  },
  warn: error => console.warn('Anton Bonjour publisher unavailable; manual LAN access remains available:', error),
})

let shuttingDown = false
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return
  shuttingDown = true
  console.info(`Received ${signal}; stopping Anton Bridge`)
  server.stop(true)
  await stopBonjour()
  try {
    await getChromeManager().shutdown()
  } catch (error) {
    console.warn(error instanceof Error ? error.message : error)
  }
  try {
    await stopHarness()
  } catch (error) {
    console.warn(error instanceof Error ? error.message : error)
  }
  process.exit(0)
}

process.on('SIGINT', () => void shutdown('SIGINT'))
process.on('SIGTERM', () => void shutdown('SIGTERM'))
