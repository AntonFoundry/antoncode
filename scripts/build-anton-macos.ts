import { spawn, spawnSync } from 'node:child_process'
import { closeSync, cpSync, existsSync, mkdtempSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { desktopTargetBuildPaths } from '../apps/desktop/scripts/desktop-build-paths.mjs'
import { downloadNodeRuntime } from './primary-runtime/prepare.ts'

const harnessRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const sourceRoot = resolve(harnessRoot, '..')
const bridgeRoot = resolve(harnessRoot, 'apps', 'anton-bridge')
const contextRoot = resolve(sourceRoot, 'c0ntext')
const c0ntext2Root = resolve(sourceRoot, 'c0ntext2')
const c0ntextAppPath = join(c0ntext2Root, 'build', 'c0ntext.app')
// Never rewrite the installed app in place: the running Harness lazily imports
// provider modules and launches rg from that tree. An in-place rsync --delete
// can therefore make a live turn lose a module or executable halfway through.
// Build into a hidden staging bundle under the repo's dist/ (a build-artifact
// directory, never the install location), then install it into ANTON_INSTALL_DIR
// (default /Applications) with rename(2) after quitting the old app; the
// replaced bundle goes to the Trash instead of accumulating beside the install
// (recoverable from the Trash for 30 days). The staging name is not a
// documented interface, so nothing outside this script targets it.
const appRoot = resolve(harnessRoot, 'dist/.anton-staging.app')
const installDir = process.env.ANTON_INSTALL_DIR ?? '/Applications'
const installedRoot = join(installDir, 'Anton.app')
const contents = join(appRoot, 'Contents')
const resources = join(contents, 'Resources')
const macOS = join(contents, 'MacOS')

/** Block briefly without a runtime-specific global, so the script typechecks under plain Node types. */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

function run(command: string[], cwd = bridgeRoot): void {
  const [binary, ...args] = command
  if (binary === undefined) throw new Error('run() requires a non-empty command')
  const result = spawnSync(binary, args, { cwd, stdio: 'inherit' })
  if (result.status !== 0) throw new Error(`${command.join(' ')} failed with status ${result.status}`)
}

/**
 * Install the standalone Node the 0.2 runtime lock pins (version and SHA-256 in
 * scripts/primary-runtime/lock.json), through the same verified, hash-keyed
 * download cache the Desktop build fills.
 * @param destination - directory receiving bin/node and LICENSE.
 */
async function bundledNode(destination: string): Promise<void> {
  const target = process.arch === 'arm64' ? 'mac-arm64' : process.arch === 'x64' ? 'mac-x64' : undefined
  if (target === undefined) throw new Error(`Unsupported macOS architecture: ${process.arch}`)
  await downloadNodeRuntime(target, destination, desktopTargetBuildPaths(target).downloads)
}

function syncDirectory(source: string, destination: string, excludes: string[], includeRoots?: string[]): void {
  const filters = ['.git', '.env', '.env.*', '.anton', '.dsh', ...excludes].flatMap(pattern => ['--exclude', pattern])
  if (includeRoots !== undefined) {
    for (const pattern of includeRoots) filters.push('--include', `/${pattern}`)
    filters.push('--exclude', '/*')
  }
  run(['rsync', '-a', '--delete', ...filters, `${source}/`, `${destination}/`])
}

/** Return the first source TypeScript path in a packaged first-party tree, if any. */
function firstSourceTypeScript(root: string): string | undefined {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    // Third-party dependencies may intentionally carry TypeScript source; the
    // shipping invariant applies only to our first-party package trees.
    if (entry.isDirectory() && entry.name === 'node_modules') continue
    const path = join(root, entry.name)
    if (entry.isDirectory()) {
      const nested = firstSourceTypeScript(path)
      if (nested !== undefined) return nested
    } else if (entry.isFile()
      && !entry.name.endsWith('.d.ts')
      && (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx'))) {
      return path
    }
  }
  return undefined
}

/**
 * Every symbolic link under `root` whose target does not exist. Links into
 * development-only or other-platform packages survive the copy without their
 * targets, and a dangling link makes `codesign --verify --deep` fail.
 * @param root - directory to scan without following links.
 * @returns absolute paths of the dangling links.
 */
function danglingSymlinks(root: string): string[] {
  const found: string[] = []
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name)
    if (entry.isSymbolicLink()) {
      if (!existsSync(path)) found.push(path)
    } else if (entry.isDirectory()) {
      found.push(...danglingSymlinks(path))
    }
  }
  return found
}

/** Remove dangling symbolic links the bundle sync copied. */
function pruneDanglingSymlinks(root: string): void {
  const dangling = danglingSymlinks(root)
  for (const path of dangling) rmSync(path)
  if (dangling.length > 0) console.log(`Removed ${String(dangling.length)} dangling symlinks from the bundle`)
}

/** Fail before signing when a dangling symbolic link remains. */
function assertNoDanglingSymlinks(root: string): void {
  const dangling = danglingSymlinks(root)
  if (dangling.length > 0) {
    throw new Error(`Anton bundle contains dangling symlinks:\n${dangling.slice(0, 20).join('\n')}`)
  }
}

/**
 * Reject an Anton candidate which cannot run the built Harness or which copied
 * readable first-party implementation TypeScript into its package directories.
 * Generated `.d.ts` declarations and third-party dependencies are allowed.
 */
function assertLibOnlyHarnessBundle(): void {
  const bundledHarness = join(resources, 'deepseek-harness')
  const bundledContextPlugin = join(resources, 'c0ntext', 'deepseek-harness-plugin')
  const required = [
    join(resources, 'node', 'bin', 'node'),
    join(bundledHarness, 'apps', 'cli', 'lib', 'bin.js'),
    join(bundledContextPlugin, 'lib', 'index.js'),
    join(bundledContextPlugin, 'lib', 'client.js'),
  ]
  for (const path of required) {
    if (!existsSync(path)) throw new Error(`Anton package is missing required built runtime file: ${path}`)
  }
  for (const root of [join(bundledHarness, 'apps'), join(bundledHarness, 'packages'), bundledContextPlugin]) {
    const source = firstSourceTypeScript(root)
    if (source !== undefined) throw new Error(`Anton package must not contain first-party TypeScript source: ${source}`)
  }
}

/**
 * Refuse to package a bundle that carries the developer's credentials or a
 * machine-local secret file. The staging copy is what gets signed and
 * published, so this is the last point where a leaked `.env` can be caught.
 *
 * The scan covers first-party files (the workspace tree minus every
 * `node_modules`, plus the app's own Resources). Third-party packages are
 * excluded because their own test fixtures legitimately contain key-shaped
 * strings such as `-----BEGIN PRIVATE KEY-----`.
 */
function assertNoSecretsInBundle(): void {
  const forbidden = /^(?:\.git|\.env(?:\..*)?|\.anton|\.dsh|\.?credentials\.ya?ml|id_rsa(?:\..*)?|session(?:\.[\w-]+)*\.jsonl)$/u
  const secret = new RegExp([
    'sk-[A-Za-z0-9]{20,}', 'sk_[A-Za-z0-9]{20,}', 'ghp_[A-Za-z0-9]{20,}',
    // A real access key ID stands alone; inside base64 data (pdf.js's wasm) the
    // same letters run on, so the pattern requires a non-alphanumeric edge.
    '(?<![A-Za-z0-9])AKIA[0-9A-Z]{16}(?![A-Za-z0-9])', 'AIza[0-9A-Za-z_-]{30,}', 'xox[baprs]-[A-Za-z0-9-]{10,}',
    '-----BEGIN [A-Z ]*PRIVATE KEY-----',
  ].join('|'))
  // Public keys third-party code ships by design: Chrome DevTools' Chrome UX
  // Report key (chrome-devtools-frontend, inside the opt-in inspector's
  // prebuilt frontend). Exempt by exact value, never by pattern.
  const publicKeys = ['AIzaSyCCSOx25vrb5z0tbedCB3_JRzzbVW6Uwgw']
  const home = homedir()
  const leaks: string[] = []
  const canonicalApp = realpathSync(appRoot)
  const walk = (dir: string, scanText: boolean): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      const shippedPath = path.slice(appRoot.length + 1)
      if (forbidden.test(entry.name)) {
        leaks.push(shippedPath)
        continue
      }
      if (entry.isSymbolicLink()) {
        const target = realpathSync(path)
        if (!target.startsWith(`${canonicalApp}${sep}`)) leaks.push(shippedPath)
        continue
      }
      if (entry.isDirectory()) {
        walk(path, scanText && entry.name !== 'node_modules')
        continue
      }
      if (!scanText || !entry.isFile()) continue
      if (entry.name.endsWith('.pem')) {
        leaks.push(shippedPath)
        continue
      }
      if (!/\.(m?js|json|ya?ml|md|sh|py|txt|plist)$/.test(path)) continue
      const contents = publicKeys.reduce((scanned, key) => scanned.replaceAll(key, ''), readFileSync(path, 'utf8'))
      if (secret.test(contents) || contents.includes(home)) leaks.push(shippedPath)
    }
  }
  walk(appRoot, true)
  if (leaks.length > 0) {
    throw new Error(`Anton bundle would ship credentials or secret files:\n${[...new Set(leaks)].sort().join('\n')}`)
  }
}


function appIcon(destination: string): void {
  const source = join(bridgeRoot, 'macos', 'AppIcon.png')
  const temporary = mkdtempSync(join(tmpdir(), 'anton-icon-'))
  const iconset = join(temporary, 'Anton.iconset')
  mkdirSync(iconset)
  try {
    for (const points of [16, 32, 128, 256, 512]) {
      for (const scale of [1, 2]) {
        const pixels = points * scale
        const name = scale === 1 ? `icon_${points}x${points}.png` : `icon_${points}x${points}@2x.png`
        run(['sips', '-z', String(pixels), String(pixels), source, '--out', join(iconset, name)])
      }
    }
    run(['iconutil', '-c', 'icns', iconset, '-o', destination])
  } finally {
    rmSync(temporary, { recursive: true, force: true })
  }
}

if (process.platform !== 'darwin') throw new Error('The macOS app bundle can only be built on macOS')
if (!existsSync(harnessRoot) || !existsSync(contextRoot)) throw new Error('Expected sibling deepseek-harness and c0ntext directories')

rmSync(appRoot, { recursive: true, force: true })
mkdirSync(join(resources, 'bin'), { recursive: true })
mkdirSync(macOS, { recursive: true })

run(['bun', 'build', '--compile', '--outfile', join(resources, 'bin', 'anton-bridge'), 'src/index.ts'], bridgeRoot)
run(['clang', '-mmacosx-version-min=13.0', '-Wall', '-Wextra', '-Werror', join(bridgeRoot, 'macos', 'bonjour-publisher.c'),
  '-o', join(resources, 'bin', 'anton-bonjour-publisher')])
await bundledNode(join(resources, 'node'))

// Bundle the c0ntext memory engine app inside Anton.app
if (!existsSync(c0ntextAppPath)) {
  throw new Error(`c0ntext engine app not found at ${c0ntextAppPath}. Build it first with: cd ${c0ntext2Root} && C0NTEXT_VERSION=0.1.0 ./packaging/macos/build-app.sh`)
}
console.log(`==> Bundling c0ntext engine from ${c0ntextAppPath}`)
rmSync(join(resources, 'c0ntext'), { recursive: true, force: true })
cpSync(c0ntextAppPath, join(resources, 'c0ntext'), { recursive: true })

cpSync(join(bridgeRoot, 'macos', 'Info.plist'), join(contents, 'Info.plist'))
cpSync(join(bridgeRoot, 'macos', 'install-update.sh'), join(resources, 'install-update.sh'))
appIcon(join(resources, 'Anton.icns'))
// Desktop tools plugin (browser driver + notifications) the bridge copies into
// the main profile. Built separately from the compiled bridge because the
// Harness loader imports it as a profile-local ESM module.
mkdirSync(join(resources, 'plugins'), { recursive: true })
run(['bun', 'build', '--target', 'node', '--format', 'esm',
  '--outfile', join(resources, 'plugins', 'anton-desktop-tools.js'), 'src/desktop-tools.ts'], bridgeRoot)
// The launcher must run on every macOS the bundle declares; without an
// explicit target swiftc uses the build machine's OS as the minimum.
const minimumSystemVersion = /<key>LSMinimumSystemVersion<\/key>\s*<string>([^<]+)<\/string>/
  .exec(readFileSync(join(bridgeRoot, 'macos', 'Info.plist'), 'utf8'))?.[1]
if (minimumSystemVersion === undefined) throw new Error('Info.plist does not declare LSMinimumSystemVersion')
const swiftArch = process.arch === 'arm64' ? 'arm64' : process.arch === 'x64' ? 'x86_64' : undefined
if (swiftArch === undefined) throw new Error(`Unsupported macOS architecture: ${process.arch}`)
run(['swiftc', '-parse-as-library',
  '-target', `${swiftArch}-apple-macos${minimumSystemVersion}`,
  '-framework', 'Cocoa',
  '-framework', 'WebKit',
  '-framework', 'ServiceManagement',
  join(bridgeRoot, 'macos', 'AntonApp.swift'),
  join(bridgeRoot, 'macos', 'AntonReleaseUpdate.swift'),
  join(bridgeRoot, 'macos', 'AntonWindow.swift'),
  join(bridgeRoot, 'macos', 'NativeSidebarBrowser.swift'),
  join(bridgeRoot, 'macos', 'NativeConsentCode.swift'),
  join(bridgeRoot, 'macos', 'AntonCore', 'Sources', 'AntonCore', 'CoreSupervision.swift'),
  '-o', join(macOS, 'Anton')])

// Harness runs from its built lib/ tree. The workspace's own src/ dirs and
// every *.ts/*.tsx file are excluded so the bundle carries no readable
// TypeScript; node_modules dependencies keep their src/ (some, like koffi,
// ship their runtime JS there). Stale bun-build bridge artifacts are dead
// weight. Keep node_modules: workspace symlinks remain valid because the
// whole tree is copied together.
syncDirectory(harnessRoot, join(resources, 'deepseek-harness'), ['/.git', '/.github', '/.gitlab-ci.yml', '/.gitignore', '/.gitattributes',
  // Credentials and machine-local state never enter a distributed bundle.
  // `.env` in particular is the developer's real key file.
  '/.env', '/.env.*', '/.pnpm-store', '/.claude', '/.commandcode', '/.tmp', '/tmp', '/dsh-session', '/plugins',
  '/.DS_Store', '**/.DS_Store',
  // Package-manager bin shims and metadata embed the build machine's absolute
  // paths and are never read by the packaged runtime.
  'node_modules/.bin', 'node_modules/.cache', 'node_modules/.modules.yaml', 'node_modules/.pnpm-workspace-state-v1.json',
  // Local Python virtualenvs are per-machine build artifacts whose dist-info
  // records this checkout's absolute path; the secret guard rightly refuses to
  // ship them, and the packaged runtime never loads an SDK venv.
  'python/**/.venv', '**/venv', '**/.venv', '__pycache__', '.pytest_cache',
  '/command-code-session*.html', '/graphify-out', '/.rgignore', '/.jscpd.json',
  '/dist', '/dist *', '/.turbo', 'packages/*/*/src', 'apps/*/src', '*.ts', '*.tsx', '*.map', '*.bun-build', 'apps/anton-bridge/dist', 'apps/*/dist *',
  // Repository-only surfaces never needed at runtime: internal notes and
  // planning docs, generated docs and the website projection, build scripts,
  // and the runnable-examples leaves. Shipping them leaks internal material
  // and adds dead weight; agents load AGENTS.md from their workspace, not
  // from the app bundle.
  '/*.md', '/.agents/notes', '/docs', '/website', '/scripts', '/examples',
  // Dev-run residue and repo-local tooling configs: never runtime inputs.
  '/.sessions', '/.artifacts', '/knip.json', '/lefthook.yml', '/CONTRIBUTING.i18n.yaml',
  // Port checkpoints, the visual baseline, and Electron packaging output are
  // repository-only; the last alone is over a gigabyte.
  '/.anton-port', '/.anton-visual-baseline', 'apps/*/.desktop-build',
  // Electron packaging templates; the bundled runtime never reads them.
  'apps/desktop/.env.*',
  'tsconfig*.tsbuildinfo', '/.oxlintrc.json', '/.oxlintrc.staged.json',
  // The bridge ships as the compiled binary plus its plugin; its source,
  // Swift project, vault LaunchAgent, and stale native build dirs carry
  // machine-local absolute paths.
  '/apps/anton-bridge',
  // Tests and their snapshots are never runtime inputs; fixtures also carry
  // machine-specific paths in expected output.
  'apps/*/tests', 'packages/*/*/tests',
  // tsc emits tests alongside declarations; the compiled specs embed the
  // build machine's absolute import paths.
  'apps/*/lib/types/tests', 'packages/*/*/lib/types/tests',
  'node_modules/.vitest-cache', 'node_modules/.vite'], [
  'LICENSE', 'package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'apps/***', 'native/***',
  'node_modules/***', 'packages/***', 'patches/***', 'python/***', 'vendor/***',
])
cpSync(join(harnessRoot, 'THIRD_PARTY_NOTICES.md'), join(resources, 'deepseek-harness', 'THIRD_PARTY_NOTICES.md'))
// Anton bundles the memory-service client plugin only. The service itself is
// a separate product reached over its configured endpoint — no service
// implementation, configuration, or infrastructure files enter the bundle.
syncDirectory(join(contextRoot, 'deepseek-harness-plugin'), join(resources, 'c0ntext', 'deepseek-harness-plugin'), ['/src', '/tests', '/README.md', '/CHANGELOG.md', '/pnpm-lock.yaml', '/tsconfig.json', '/tsdown.config.ts', '*.ts', '*.tsx', '*.map',
  // Package-manager shims and metadata embed this machine's absolute paths;
  // the plugin resolves its real dependencies without them.
  'node_modules/.bin', 'node_modules/.cache', 'node_modules/.modules.yaml', 'node_modules/.ignored',
  'node_modules/.vitest-cache', 'node_modules/.vite',
  'node_modules/.pnpm-workspace-state-v1.json'])
// Fail the candidate build rather than shipping a bridge which can listen but
// cannot launch Harness because its memory plugin is absent.
const bundledPluginManifest = join(resources, 'c0ntext', 'deepseek-harness-plugin', 'package.json')
if (!existsSync(bundledPluginManifest)) {
  throw new Error(`Bundled c0ntext plugin was not copied to ${bundledPluginManifest}`)
}
pruneDanglingSymlinks(appRoot)

// Shielding pass: the shipped tree carries compiled JavaScript only, and
// minifying it keeps implementation details unreadable in a distributed
// bundle. The loader's contract survives unchanged — ESM import and export
// names, package.json manifests, and file paths are exactly what they were —
// so plugin loading, realm isolation, hot-reload, and plugin installs behave
// identically. node_modules ships as published and is not touched. Set
// ANTON_NO_SHIELD=1 to skip (readable shipped JS for debugging a packaging
// failure).
if (process.env.ANTON_NO_SHIELD !== '1') {
  const esbuildUrl = readdirSync(join(harnessRoot, 'node_modules', '.pnpm'), { withFileTypes: false })
    .filter(name => typeof name === 'string' && name.startsWith('esbuild@'))
    .sort()
    .map(name => `file://${join(harnessRoot, 'node_modules', '.pnpm', String(name), 'node_modules', 'esbuild', 'lib', 'main.js')}`)
    .at(-1)
  if (esbuildUrl === undefined) throw new Error('Anton shielding pass: no esbuild package under node_modules/.pnpm')
  const { transformSync } = await import(esbuildUrl)
  const harnessLibRoots = [
    join(resources, 'deepseek-harness', 'packages'),
    join(resources, 'deepseek-harness', 'apps'),
    join(resources, 'deepseek-harness', 'vendor'),
    join(resources, 'c0ntext', 'deepseek-harness-plugin', 'lib'),
  ]
  let shieldedFiles = 0
  let shieldedBytes = 0
  const walkLib = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules') continue
        walkLib(path)
        continue
      }
      if (!entry.name.endsWith('.js')) continue
      const code = readFileSync(path, 'utf8')
      const shebang = code.startsWith('#!') ? code.slice(0, code.indexOf('\n') + 1) : ''
      const body = shebang === '' ? code : code.slice(shebang.length)
      const minified = transformSync(body, { minify: true, format: 'esm', target: 'es2024', loader: 'js' })
      const next = shebang === '' ? minified.code : `${shebang}${minified.code}`
      if (next !== code) {
        writeFileSync(path, next)
        shieldedFiles += 1
        shieldedBytes += code.length - next.length
      }
    }
  }
  for (const libRoot of harnessLibRoots) {
    if (existsSync(libRoot)) walkLib(libRoot)
  }
  console.log(`Shielded ${shieldedFiles} shipped JS files (−${Math.round(shieldedBytes / 1024)} KiB)`)
}

assertLibOnlyHarnessBundle()
assertNoSecretsInBundle()

/**
 * End-to-end boot smoke: run the staged bridge exactly as the app would
 * (temp DSH_HOME, private ports, bundled node) and require the harness to
 * reach ready. This exercises the full profile composition — every plugin
 * the app will load, including profile-linked dev plugins — so a broken
 * entry fails the build instead of shipping a bundle that dies on launch.
 * The bridge keeps running once ready, so the spawnSync timeout is the
 * ordinary stop for a passing run; the Web profile prints its readiness URL first.
 */
function smokeBootStaging(): void {
  const tempHome = mkdtempSync(join(tmpdir(), 'anton-smoke-'))
  // Use random high ports to avoid conflicts with running instances
  const bridgePort = 38000 + Math.floor(Math.random() * 1000)
  const harnessPort = 39000 + Math.floor(Math.random() * 1000)
  const bridgeEnv: NodeJS.ProcessEnv = {
    ...process.env,
    ANTON_DSH_ROOT: join(resources, 'deepseek-harness'),
    ANTON_CONTEXT_PLUGIN_ROOT: join(resources, 'c0ntext', 'deepseek-harness-plugin'),
    ANTON_DSH_HOME: join(tempHome, 'dsh'),
    ANTON_BRIDGE_PORT: String(bridgePort),
    ANTON_BRIDGE_LAN: 'false',
    ANTON_BRIDGE_BONJOUR: 'false',
    ANTON_HARNESS_PORT: String(harnessPort),
    ANTON_NODE_BINARY: join(resources, 'node', 'bin', 'node'),
    ANTON_AUTO_START: 'true',
    // The smoke must not touch the installed app's state: its bridge config,
    // the user's launcher in ~/.local/bin, and the auto-repair agent (which
    // reads the live Application Support logs and swaps the app in place).
    ANTON_BRIDGE_CONFIG: join(tempHome, 'bridge.json'),
    ANTON_INSTALL_CLI: 'false',
    ANTON_AUTO_REPAIR: 'false',
  }
  let output = ''
  try {
    const result = spawnSync(join(resources, 'bin', 'anton-bridge'), [], {
      env: bridgeEnv, encoding: 'utf8', timeout: 120_000, killSignal: 'SIGTERM',
    })
    output = `${result.stdout}\n${result.stderr}`
    // The ready marker is the web face's own banner; see the web-app bundle's
    // startup print.
    if (!output.includes('anton web:')) {
      throw new Error(`boot smoke failed — the staged harness never reached ready. Last output:\n${output.split('\n').slice(-40).join('\n')}`)
    }
    // A plugin that fails to load is skipped and the harness still prints its
    // ready line, so a degraded boot must fail the candidate explicitly.
    const degraded = output.split('\n').filter(line => /degraded boot|failed to apply loader entry/.test(line))
    if (degraded.length > 0) {
      throw new Error(`boot smoke failed — the staged harness reached ready with plugins missing:\n${[...new Set(degraded)].join('\n')}`)
    }
    console.log('Boot smoke passed: staged harness reached ready under the full profile composition')
    const repair = spawnSync(join(resources, 'node', 'bin', 'node'), [
      join(resources, 'deepseek-harness', 'apps', 'cli', 'lib', 'bin.js'),
      '--profile', 'repair', '--dump-config',
    ], {
      env: { ...process.env, DSH_HOME: bridgeEnv.ANTON_DSH_HOME },
      encoding: 'utf8', timeout: 30_000,
    })
    if (repair.status !== 0 || !repair.stdout.includes('headless-runner')) {
      throw new Error(`boot smoke failed — the staged repair profile cannot compose. Output:\n${repair.stdout}\n${repair.stderr}`)
    }
    console.log('Boot smoke passed: staged repair profile includes the one-shot runner')
  } finally {
    rmSync(tempHome, { recursive: true, force: true })
  }
}
smokeBootStaging()
// Ensure all file handles from boot smoke are closed before signing
sleepSync(500)
assertNoDanglingSymlinks(appRoot)
run(['codesign', '--force', '--sign', '-', '-i', 'dev.antoncode.anton.bonjour',
  join(resources, 'bin', 'anton-bonjour-publisher')])
run(['codesign', '--force', '--sign', '-', '-i', 'dev.antoncode.anton.bridge', '-r=designated => identifier "dev.antoncode.anton.bridge"', join(resources, 'bin', 'anton-bridge')])
run(['codesign', '--force', '--sign', '-', '-i', 'dev.antoncode.anton.node', '-r=designated => identifier "dev.antoncode.anton.node"', join(resources, 'node', 'bin', 'node')])
run(['codesign', '--force', '--sign', '-', '-i', 'dev.antoncode.anton', '-r=designated => identifier "dev.antoncode.anton"', appRoot])
run(['codesign', '--verify', '--deep', '--strict', appRoot])

console.log(`Built ${appRoot}`)
console.log(`Size: use du -sh ${appRoot}`)
if (process.env.ANTON_BUILD_ONLY === '1') {
  console.log('Build-only mode: staged app is signed and smoke-tested; installed Anton was not changed')
  process.exit(0)
}

// Install. The swap runs in scripts/anton-install-helper.sh, detached into its
// own session. The usual caller is an agent running inside the Harness inside
// the very app being replaced: quitting that app kills this process, so any
// install work done here would die before it could relaunch anything.
// ANTON_IN_PLACE_SWAP=1 (the recovery repair agent) swaps without quitting.
const inPlaceSwap = process.env.ANTON_IN_PLACE_SWAP === '1'
const supportDir = join(homedir(), 'Library', 'Application Support', 'Anton')
const resultFile = join(supportDir, 'last-install.json')
const installLog = join(homedir(), 'Library', 'Logs', 'Anton-install.log')
mkdirSync(supportDir, { recursive: true })
mkdirSync(dirname(installLog), { recursive: true })
rmSync(resultFile, { force: true })
const logFd = openSync(installLog, 'a')
const installer = spawn('/bin/sh', [join(harnessRoot, 'scripts', 'anton-install-helper.sh')], {
  detached: true,
  stdio: ['ignore', logFd, logFd],
  env: {
    ...process.env,
    ANTON_STAGING: appRoot,
    ANTON_INSTALLED: installedRoot,
    ANTON_RESULT: resultFile,
    ANTON_IN_PLACE: inPlaceSwap ? '1' : '0',
    // Lets the helper ignore the invoking turn when it asks what is still running.
    ANTON_CALLER_SESSION: process.env.DSH_SESSION_ID ?? '',
    // A terminal caller watches the result below; a tool call needs a moment to return first.
    ANTON_STARTUP_DELAY: process.stdout.isTTY ? '0' : '3',
  },
})
installer.unref()
closeSync(logFd)

if (!process.stdout.isTTY) {
  console.log(`Install handed to a detached helper (pid ${String(installer.pid)}). Anton will quit, swap the bundle and relaunch by itself.`)
  console.log(`Progress: ${resultFile}   Log: ${installLog}`)
  process.exit(0)
}

// Interactive: follow the helper to completion so the terminal reports the real outcome.
const deadline = Date.now() + 240_000
let outcome: { status?: string; detail?: string } = {}
while (Date.now() < deadline) {
  if (existsSync(resultFile)) {
    try { outcome = JSON.parse(readFileSync(resultFile, 'utf8')) as typeof outcome } catch { outcome = {} }
    if (outcome.status === 'ok' || outcome.status === 'failed') break
  }
  sleepSync(500)
}
if (outcome.status === 'ok') {
  console.log(`Installed ${installedRoot}: ${outcome.detail ?? 'ok'}`)
} else {
  console.error(`Install did not complete (${outcome.status ?? 'no status'}): ${outcome.detail ?? 'see log'}\nLog: ${installLog}`)
  process.exit(1)
}
