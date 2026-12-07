# Anton Bridge

Anton Bridge is the first local-runtime layer for Anton. It is a small Bun
daemon that starts and supervises a DeepSeek Harness Web process, confirms the
health of the configured memory service, and presents Harness at a stable local
URL.

It intentionally does **not** replace DeepSeek Harness or the memory service.
The memory plugin remains enabled in the DeepSeek Harness `web` profile, while
this bridge owns local lifecycle and is the future home for the tray app,
browser extension pairing, permissions, and durable agents.

The memory plugin is endpoint-neutral. Its profile has a safe local default,
but Anton Bridge supplies `ANTON_CONTEXT_ENDPOINT` to Harness at launch. That
lets one Harness installation target any approved service endpoint now and the
same configuration seam can later target a hosted endpoint. The service itself
is a separate product: this codebase ships only the client plugin and never
references the service's implementation.

## Run locally

Prerequisites:

- Bun 1.3 or newer.
- This DeepSeek Harness checkout.
- The memory plugin beside the checkout at `../c0ntext/deepseek-harness-plugin`
  (or set `ANTON_CONTEXT_PLUGIN_ROOT`).
- The harness built to `lib/` — the bridge launches the built CLI
  (`apps/cli/lib/bin.js`), not the TypeScript source: `npm run build:lib:host`
  (the bridge falls back to `src/bin.ts` only when you set
  `ANTON_HARNESS_ENTRY`/`ANTON_HARNESS_LOADER=tsx/esm` yourself).

```sh
cd /Users/pankajdoharey/Development/Projects/ML/antoncode/deepseek-harness
pnpm run anton:dev
```

Open these URLs:

- `http://antoncode.localhost:3742/` — DeepSeek Harness, proxied by the bridge.
- `http://antoncode.localhost:3742/bridge` — local bridge lifecycle controls.
- `http://antoncode.localhost:3742/bridge/api/status` — machine-readable status.

Use the **c0ntext endpoint** field on the control page to select a local
worker URL. The selected URL is saved at `~/.anton/bridge.json` (unless
`ANTON_BRIDGE_CONFIG` is set) and Bridge restarts the Harness process it owns
so every new turn uses the selected engine. An explicit
`ANTON_CONTEXT_ENDPOINT` environment variable takes precedence, which is
useful for development and deployment automation.

### Restart and stop never kill running work

`POST /bridge/api/harness/restart`, `/harness/stop`, and the c0ntext endpoint change first ask the
Harness what runs in any workspace (`GET /api/workspaces/active`, authenticated with the Harness
launch token). Nothing running: the change runs at once. Turns, subagents or background jobs
running: the bridge answers `202 {status:"waiting", pending_change}` and runs the change by itself
when they finish. It polls every 5 seconds, gives up after `waitMs` (default 600000, maximum 3600000)
with a desktop notification, and reports the wait as `pending_change` and the ending as
`last_change` (`done`, `gave-up`, `failed`, `cancelled`) in `/bridge/api/status`.

Query parameters: `force=true` proceeds over running work and kills it; `waitMs=0` answers
`409 harness_busy` with the report instead of waiting; `caller=<sessionId>` names the asking
session so its own turn does not block the change it asked for. A Harness whose busy read fails
refuses with `409 harness_busy_unknown` unless forced; a Harness too old to have the route (404)
proceeds, logged. `POST /bridge/api/harness/pending/cancel` drops a waiting change, and
`GET /bridge/api/busy` returns the report (`busy` is `null` when the Harness could not answer) for
callers such as the installer helper. The control page offers `force` when it is refused. `anton
restart --wait <seconds> | --force` and the `anton_restart`/`anton_stop` tools use the same
parameters. Durable `schedule` reminders do not count as running work.

`.localhost` resolves to the loopback interface in modern browsers; no hosts
file change is needed. The explicit `:3742` avoids privileged-port and port
conflict concerns during development.

DNS cannot map a hostname to a non-standard TCP port. If port 80 is available
on the machine, start the bridge with `ANTON_BRIDGE_PORT=80 bun run start` and
use the clean `http://antoncode.localhost/` URL. The future installer can make
that the preferred configuration after checking for port conflicts; it must
retain the explicit-port fallback because another local application may already
own port 80.

`Ctrl-C` stops the bridge and, if the bridge launched it, stops Harness as
well. If Harness was already running before the bridge started, the bridge will
reuse it and deliberately refuses to kill a process it does not own.

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `ANTON_BRIDGE_PORT` | `3742` | Loopback port for Anton Bridge. |
| `ANTON_HARNESS_PORT` | `3080` | DeepSeek Harness Web port. |
| `ANTON_DSH_PROFILE` | `web` | DeepSeek Harness profile with c0ntext enabled. |
| `ANTON_DSH_ROOT` | this checkout | Harness source checkout. |
| `ANTON_HARNESS_ENTRY` | built CLI (`apps/cli/lib/bin.js`) | Override the bundled/installed Harness CLI entrypoint. |
| `ANTON_HARNESS_LOADER` | *(empty — built JavaScript)* | Node import loader for a TypeScript Harness entrypoint; set `tsx/esm` when running from source, leave empty for built JavaScript. |
| `ANTON_NODE_BINARY` | `node` | Node executable used to launch Harness. |
| `ANTON_CONTEXT_ENDPOINT` | `http://127.0.0.1:8090` | Memory-service health endpoint. |
| `ANTON_CONTEXT_PLUGIN_ROOT` | sibling checkout or bundled plugin | Memory-plugin package linked into the Harness profile. |
| `ANTON_BRIDGE_CONFIG` | `~/.anton/bridge.json` | Persistent Bridge preferences, including the memory-service endpoint and LAN access. |
| `ANTON_AUTO_START` | `true` | Set to `false` to start Harness only from the control page. |
| `ANTON_BRIDGE_LAN` | `false` | Set to `true` to bind every interface and require the LAN token (see [LAN access](#lan-access)). |
| `ANTON_BRIDGE_LAN_TOKEN` | *(none)* | Shared secret for LAN clients; at least 16 characters. |

## Build a local executable

```sh
pnpm run anton:build
./dist/anton-bridge
```

For a compiled executable, set `ANTON_DSH_ROOT` explicitly. The executable is
the daemon payload that a future signed macOS app, Windows installer, or Linux
package will install and supervise.

## macOS app bundle

Download the Apple silicon DMG from the [latest Anton release](https://github.com/AntonFoundry/antoncode/releases/latest).

Build a local, Apple-silicon/native-architecture Anton menu-bar app with:

```sh
pnpm run anton:build:macos
```

The bundle contains the compiled Bridge, a Node runtime, the built Harness runtime, the memory-service client and engine, and the desktop tools plugin. The packager copies runtime directories and dependencies and checks the candidate for developer credentials, local state, and links outside the app. First launch installs the `anton` CLI into `~/.local/bin`. The app and CLI share the app-owned Harness home at `~/.anton/dsh`.

Open Anton shows the Bridge Web UI in a native window (a `WKWebView` in [AntonWindow.swift](macos/AntonWindow.swift)). While the window is open, Anton has a Dock icon and an app menu with Cmd+W, Cmd+Q, editing shortcuts, and reload; the window keeps its size and position across launches, and clicking the Dock icon reopens it. Closing the window leaves the Bridge, menu-bar item, and recovery watchdog running and returns Anton to menu-bar-only presentation. Pages from any origin other than the Bridge open in the default browser, and Open in Browser shows the current page there. A popup to the Bridge, a blank popup, or a popup to a listed sign-in host (Google, GitHub, Microsoft, Apple, OpenAI, Anthropic) opens in a child sign-in window that keeps `window.opener`; other popups open in the default browser. Downloads ask for a save location, `prompt()` and file pickers use native dialogs, Cmd+P prints, and files can be dropped onto page drop targets. Camera and microphone requests are allowed only from the Bridge origin and only after the user confirms. The window keeps its own persistent cookies, separate from Safari: the first visit signs in through the Bridge's launch-token retry, as in a browser. JavaScript `window.print()` is not supported; use Cmd+P.

The Context Browser places its native guest inside the page viewport using WebKit’s title-bar inset. The navigation controls and address field stay in the Anton window above the guest. Clicking the page activates the Context pane while the guest keeps keyboard input. The window forwards the command palette, workspace and buffer picker chords, and tab cycling from the focused guest to Anton’s layout.

When the main Harness stays down, Anton starts the recovery profile and launches one automatic repair task through its app-owned `repair` profile. That profile uses the bundled headless runner and the saved default model. The bridge refreshes the repair profile manifest at startup and reports `running`, `done`, or `failed` through `/bridge/api/recovery/state`; Anton returns to the main profile only after `done`.

The download is ad-hoc signed and has no Apple notarization. macOS may require approval in Privacy & Security on first launch. The bridge connects to the memory service at the configured endpoint (`ANTON_CONTEXT_ENDPOINT` or the control-page field).

## macOS updates

Anton checks the latest stable [AntonFoundry release](https://github.com/AntonFoundry/antoncode/releases/latest) shortly after startup and every hour while the app is running. It compares the release tag with its bundle version and installs a newer, verified release after the Harness becomes idle. **Check for Updates…** performs a manual check. **Install Updates Automatically** in the menu-bar menu controls background installation.

Publish the Apple silicon image as `Anton-macos-arm64.dmg` and its detached signature as `Anton-macos-arm64.dmg.sig`. The stable tag must be `v` followed by the application's three-component version. Run `scripts/sign-anton-macos-update.sh path/to/Anton-macos-arm64.dmg` after creating the DMG. The signer uses `ANTON_UPDATE_SIGNING_KEY` or the maintainer key at `~/.anton/release-signing/macos-update-p256.pem`. Keep the key outside the checkout and release assets. Anton embeds only the public key and verifies the signature, SHA-256 digest, and app bundle before installing.

## Security boundary

The bridge listens only on `127.0.0.1` unless LAN access is enabled. Its start/stop endpoints are under `/bridge/api` and reject cross-origin browser requests, and they stay loopback-only even with LAN access on. This is local development plumbing, not the final remote-control protocol: the browser extension and hosted `antoncode.dev` flow will add device pairing, scoped workspace capabilities, request signing, and user approvals.

## LAN access

Other machines can reach the app through the bridge; Harness itself never leaves loopback, so every remote request is relayed. Enable it in `~/.anton/bridge.json`:

```json
{ "lanAccess": { "enabled": true, "token": "<at least 16 characters>" } }
```

The environment overrides the file with `ANTON_BRIDGE_LAN=true` and `ANTON_BRIDGE_LAN_TOKEN`. Enabling access without a usable token stops the bridge at startup instead of binding an unauthenticated door.

A remote client opens `http://<machine>:3742/?token=<token>` once. The bridge trades that token for an `HttpOnly; SameSite=Lax` cookie and redirects to the same URL without it, so the token does not stay in history or logs. A query token is accepted only on `GET`/`HEAD`; writes need the cookie, which a link cannot set. Rotate the token by changing it and restarting the bridge — every existing cookie stops matching.

Two consequences to weigh before enabling it. The app runs tools (shell, file edits, approvals) as your user, so the token is the only thing between the network and that capability; treat it like a password and keep LAN access off on untrusted networks. And the desktop surface — the control page, harness start/stop/restart, browser automation, notifications and consent endpoints — answers `404` to every non-loopback client regardless of token.

For a permanent setup prefer a tunnel over exposing the port: `ssh -L 3080:127.0.0.1:3080 you@mac` reaches Harness directly, and Tailscale reaches the bridge without opening the LAN.

The unwired certificate-pin helper compares exactly one DER certificate against an independently verified full SHA-256 fingerprint and checks its validity interval using caller-supplied time. It does not record a first-seen pin, prove possession of the private key, or replace TLS, owner consent, or grant authorization.

The bridge reserves desktop routes for verified loopback socket peers with an allowlisted request hostname. Missing or invalid peer addresses are denied. Forwarded headers do not establish locality; LAN clients still need the token for the Web relay and cannot use desktop routes.

### Experimental Bonjour advertisement on macOS

`ANTON_BRIDGE_BONJOUR=true` opts the packaged bridge into advertising its bound LAN port as `_anton._tcp.local.` after the LAN listener starts. LAN access must also be enabled. Set the opt-in in the app launcher’s environment; a Finder launch may not inherit shell variables. The helper publishes no TXT fields or credentials, but DNS-SD can disclose the default computer name and hostname. Advertisement neither discovers other machines nor grants access: keep using the existing LAN token and manual address. If the helper fails, manual LAN access remains available. Local Network permission attribution in the signed app and two-Mac discovery and withdrawal still need verification. Use the [two-Mac verification runbook](bonjour-verification.md) for the isolated manual check.

The offline candidate tracker accepts an explicitly enabled passive feed of resolved Bonjour observations. It retains at most 64 hints with lifetimes capped at two minutes, expires them on read, and clears them when stopped. An observation ID identifies a record within one feed, not a device. The tracker neither browses the network nor resolves, probes, or connects to endpoints; its output cannot establish identity or authorization.

The [native browse helper](macos/bonjour-browser.c) is a test-only prototype, packaged only in the isolated lab and not launched by production Anton. A future launcher must obtain a separate explicit opt-in before starting it: DNS-SD browsing and resolution can send multicast queries. The helper does not connect to advertised services. It emits `upsert` (ID, hostname, port) and `remove` (ID) lines over a private pipe, with tab-delimited fields. It drops TXT metadata, limits outstanding resolves, and stops when its parent pipe closes or output cannot be written. A consumer must clear all hints when the helper stops and apply its own expiry; IDs are feed-local and never establish trust.

The unwired V2 handoff evaluator accepts identity only from an injected trusted carrier verifier. It checks both leaf fingerprints, device identity, role, requested scope, and grant and certificate validity against the active ledger run. A grant ID alone confers no access. References are specific to the evaluator, carrier, and current grant snapshot; ledger mutations and reopen invalidate them. The evaluator checks immediately before a synchronous handoff and does not authenticate TLS, terminate connections, or establish trusted wall-clock time across restarts.

### POSIX pairing ledger storage

The unwired Node adapter `withPosixPinLedgerV2Store` holds the native nonblocking `flock` for the entire owner callback. Supply a stable, existing `0700` directory owned by the effective user on a local filesystem. All writers must use this adapter; never remove or relocate the directory or lock while an owner is active. The adapter checks ownership, mode, file type, and lock identity, rejects symlink and hard-link ledger files, and bounds reads. It validates V2 records before replacement, syncs the temporary file, renames within the directory, and syncs the directory before acknowledging success. It does not acquire an application grant or clear an armed record. Keep the callback open through ledger shutdown and its connection-closure barrier; receiving a store is not permission to open peer ingress.

macOS and Linux are the only supported platforms for this adapter; Windows is explicitly unsupported. A successor can acquire the lock after owner death but the V2 lifecycle refuses the abandoned armed record. Temporary-file subprocess tests exercise the macOS behavior; they do not establish Linux runtime, network filesystem, hostile same-user mutation, or power-loss guarantees. No production carrier or provisioning path calls this adapter.

The unwired `withPosixPairingOwner` scopes a coordinator to that lock. Once its callback settles, escaped access handles deny handoff, and the lock remains held until injected connection cleanup settles. A callback error or coordinator fault leaves the ledger armed. The owner tests exercise real lock contention with simulated connections; they do not verify live connection teardown.

### Offline native pairing TLS options

`macos/PairingTLSOptions.swift` accepts an injected `SecIdentity` and returns `nil` if it cannot wrap that identity. It configures TLS 1.3 only, requires peer authentication, and deliberately rejects every peer in the verification callback. The factory does not look up or export keys, construct a connection or listener, or participate in the shipped launcher. The offline SDK check and missing-identity test do not verify Keychain permission, private-key use, or live TLS behavior.

`macos/PairingPeerVerification.swift` separately checks an independently supplied full lowercase SHA-256 pin against the exact DER leaf and requires an injected trust decision for that leaf and the expected client or server role. Missing inputs, malformed certificates or pins, and failed trust deny verification. The synthetic fixture tests do not establish certificate trust or prove key possession; the TLS callback still rejects all peers.

## Agent tools: browser and notifications

Open the notification bell and select **Enable desktop notifications** to grant macOS permission. The same control disables future banners. Background jobs, completed agent responses, and subagent completions can notify you while the Anton window is unfocused or closed, as long as the menu-bar app and harness are running. Click a banner to bring Anton forward. The [notification bell](../../packages/client/ui-jobs/README.md#use-this-package) shows the available work details.

The bridge copies the agent tools plugin into the app’s `web` profile.

| Tool | What it does |
| --- | --- |
| `browser_open` | Opens an http(s) URL in the visible Anton browser (new tab, or `reuse` the current one). |
| `browser_read` | Returns the active tab's title, URL, page text (≤12k chars), a form outline with ready CSS selectors, and visible buttons. |
| `browser_fill` | Fills one form field with trusted input and reports the value the page actually holds. |
| `browser_click` | Clicks one element with a real mouse press/release, so site handlers and validation run. |
| `notify` | Queues an explicit macOS notice and adds it to Anton’s notification bell when the inbox is available. Use a short user-facing summary, not private agent mail. |

The browser is a second Chrome instance with its own profile
(`~/Library/Application Support/Anton/anton-chrome`) and an ephemeral,
loopback-only DevTools port. It never opens the user's daily Chrome profile, and
the window stays visible and interruptible. The notification queue is bounded
(20 entries, oldest dropped) and drained by the app with id-based acks.

The plugin source is `src/desktop-tools.ts`; `pnpm --filter
@deepseek-ai/anton-bridge run build:tools` builds `dist/anton-desktop-tools.js`
for a checkout run, and the macOS build ships it under `Resources/plugins`.
`ensureDesktopTools` copies it to `profiles/web/plugins/` and maintains one
managed entry in that profile's `cordis.patch.yml` while preserving user entries after it, so the tools are part of the
normal agent composition — there is no separate persona, preset, or allow-list.
The session permission policy applies to every call.

The bridge also serves the browser and notification endpoints directly
(`/bridge/api/chrome/{open,read,act}`, `/bridge/api/notify*`). They accept
origin-less loopback callers, which is how the agent tool reaches them, and
reject a browser request whose `Origin` does not match.

### Offline pairing lifecycle prototype

`src/pairing-lifecycle.ts` is not loaded by the bridge. Its tests inject a clock, unique IDs, proof verifier, committed grant store, and invalidation callback. The separate owner handle defaults to disabled and must confirm the exact immutable invitation; a confirmed redemption attempt consumes it before verification or storage. Each authorize call checks the current grant, scope, key, and expiry. Expiry is checked on demand, not by a background timer. Store mutations and invalidation require synchronous `true` acknowledgements. Disabling cancels pending enrollment, blocks admission, and requests closure of all connections without removing durable grants; explicit re-enablement can admit still-valid grants. Revocation attempts both durable removal and connection invalidation; a failure closes the instance until an external owner reconciles storage and connections. Do not reconstruct or enable a new instance after an unresolved storage fault. Production use requires a restart-safe reconciliation policy, an authenticated carrier, an actual consent surface, and verified storage and invalidation adapters. The prototype implements none of those integrations and does not create a listener, issue credentials, or use the network.

The unwired `pairing-restart.ts` prototype models an existing, explicitly provisioned grant ledger. It durably arms a new generation before exposing a snapshot and leaves interrupted runs armed; missing, corrupt, or armed records cannot be reset by opening them. Writes use one exclusive, acknowledged record replacement. Clean shutdown requires confirmed connection closure before writing the clean marker. If that final write commits but its acknowledgment is lost, the old run still fails closed; a new run can open only if the store actually contains the clean record. Tests use a fake store and a test-only POSIX file adapter in a private temporary directory. The file tests reopen the ledger after file sync, rename, and directory sync, and inject errors before rename and after directory sync. They do not simulate power loss or establish trusted time, rollback detection, or cross-process locking. Ledger snapshots are not access checks; real ingress, revocation of live connections, and an explicit dirty-recovery procedure remain unwired.

The unwired `pairing-ledger-v2.ts` validator defines a separate offline schema with both exact lowercase SHA-256 leaf certificate pins, the `device` role and `pairing` scope only, and a maximum validity interval of 24 hours. It preserves ledger generations and markers, refuses V1, mixed, and unknown records without rewriting them, and accepts at most 64 grants. The unwired `pairing-restart-v2.ts` lifecycle validates both the current and replacement record through that schema. It requires explicit provisioning and durable acknowledgment, preserves pins across clean reopen, and refuses an armed record after interrupted shutdown. The V2 tests use a serialized fake store; they do not establish filesystem durability or cross-process ownership. Neither prototype migrates records, verifies certificate validity or key possession, or authorizes access. The V1 lifecycle and restart tests remain separate.

The unwired V2 enrollment coordinator stops admission immediately when the owner requests revocation or shutdown. It drains an in-flight enrollment and durably removes any canceled grant before running queued owner controls in order. Ambiguous mutations leave the run armed and closed to admission. Revocation waits for both durable grant removal and an explicit closure acknowledgement from the injected per-grant invalidator. Either failure blocks admission and leaves the ledger armed; the tests simulate connection closure, not socket teardown. Shutdown is permanent for the current run; reversible owner disable and production connection invalidation remain unwired.

The optional offline transcript verifier binds one-use local consent to the peer-confirmed enrollment purpose, roles, scope, both certificate fingerprints and nonces, and the same opaque channel. It rechecks confirmation before and after durable insertion; a mismatch after insertion requires durable removal. When configured, the legacy fixture confirmation cannot bypass transcript checks. The trusted adapter must establish peer confirmation and nonce freshness; the validator checks data and equality, not cryptographic proof or network enrollment. Each approval consumes both nonce values across roles and channels for that coordinator run, including if consent expires, is canceled, or does not lead to a grant. After 128 transcript approvals the coordinator refuses further enrollment without evicting prior nonces; existing grants and owner controls are unaffected. This guard is not persisted: after restart the trusted adapter must still reject old evidence and establish fresh nonces on the current channel.

The unwired macOS `PairingOfflineTrust.swift` evaluator requires an independently approved exact leaf pin and explicit trust anchors. It uses the remote peer's SSL policy, requiring an independently approved hostname for a server, and checks that the resulting chain contains only the supplied certificates. It evaluates at the supplied date with trust network fetching disabled. Public fixture tests exercise the intended client and server certificate usages. This does not establish Keychain access, private-key possession, live revocation freshness, or enrollment authority; the TLS option factory still rejects every peer.

The offline `PairingIdentityLookupPolicy.swift` contract accepts an explicitly provisioned persistent locator, a team-prefixed Data Protection Keychain access group, and the independently approved local leaf fingerprint. It requests one noninteractive lookup through an injected adapter and returns the same native identity only when its exact public leaf matches. Invalid configuration causes no lookup; lookup and certificate failures return sanitized categories without fallback. The mock contract does not query Keychain, enumerate items, export keys, or establish signed-helper permissions. A future native adapter must enforce the requested backend, access group, noninteractive behavior, and native identity type.
