---
description: "Design for thin native Anton shells on Linux and Windows that reuse the tested Swift supervision core."
kind: "design"
---

# Native platform shells: Linux and Windows

English

Anton's platform shells are deliberately thin. The Bun bridge in `apps/anton-bridge/src/index.ts` is the single supervisor: it owns the Harness child, the engine, health, recovery, notifications and the loopback control API. A shell supplies only the operating-system surfaces — a window, a web view, a tray icon and installation conventions — and drives them from the bridge's HTTP endpoints.

This document records the chosen stacks and the seam shared with the Mac shell. The prototypes under `apps/anton-bridge/linux/` and `apps/anton-bridge/windows/` are scaffolds: no live OS rendering was tested in this repository, and no app was built or installed while writing them.

## Table of contents

- [Shared seam](#shared-seam)
- [Stack choices](#stack-choices)
- [Per-OS responsibilities](#per-os-responsibilities)
- [Lifecycle and status](#lifecycle-and-status)
- [Verification performed](#verification-performed)
- [Follow-ups](#follow-ups)

## Shared seam

The Mac shell is `apps/anton-bridge/macos/AntonApp.swift` (menu-bar item, supervision, status polling, notifications, recovery) plus `AntonWindow.swift` (WKWebView window). The decision logic is already isolated from AppKit in `apps/anton-bridge/macos/AntonCore/Sources/AntonCore/CoreSupervision.swift`: a Foundation-only Swift module with value types and pure functions for poll state, watchdog escalation, bridge-death windows and backoff, notification de-duplication, and the open throttle.

Every shell uses the same inputs and outputs:

- Inputs: `GET /bridge/api/status` (bridge, harness, context health, `pending_change`, `last_change`), `GET /bridge/api/busy`, `GET /bridge/api/notify/pending`, `GET /engine/...` health via the bridge status, and the one-shot restart flags under `/bridge/api/engine/restart*`.
- Outputs: `POST /bridge/api/harness/{start,stop,restart}`, `/bridge/api/engine/restart-requested`, `/bridge/api/notify/ack`, and the busy-aware restart contract. A shell never implements restart logic of its own.
- Decisions: call the pure `AntonCore` functions with the same arguments as the Mac shell. A Linux or Windows shell passes the same `HarnessState`, failure streak, death timestamps and dates; a Swift shell links the module, a C/C++/Rust shell ports the small functions verbatim with tests over the same boundary cases. The rule values are not re-invented per platform.
- Notifications: the bridge queues bounded notices; the shell claims ids with `claimNotifications` before delivering them through the OS notification system, and acks all observed ids.

The shell always points the web view at the bridge URL (`http://127.0.0.1:3742`), never at the harness directly. That keeps the browser-facing origin, cookie bootstrap and busy guard in one place.

## Stack choices

| OS | Window and web view | Tray | Rationale and license |
|---|---|---|---|
| Linux | WebKitGTK 4/6 through a small C shim using `gtk_init`/`webkit_web_view_load_uri` | `libappindicator`/StatusNotifier (`libayatana-appindicator`) | GTK is the native desktop toolkit on the major distributions and WebKitGTK is the same engine family as the Mac WKWebView, so the cookie and origin behavior is familiar. WebKitGTK and GTK are LGPL-2.1/LGPL-2.1+; Ayatana appindicator is LGPL-2.1+. A C shim avoids adding a language runtime to the shell. |
| Windows | WebView2 via the `webview2` Rust crate (Microsoft Edge Chromium, installed with the OS on Windows 11 and widely on Windows 10) | Win32 `Shell_NotifyIcon` through the `windows` crate | WebView2 is Microsoft's supported embedded web view and shares the Edge cookie store, matching the Mac shell's "one browser session" behavior. The WebView2 runtime is proprietary but redistributable under Microsoft's terms; the `webview2` Rust crate is MIT/Apache-2.0, and the `windows` crate is MIT/Apache-2.0. Rust gives one statically linked shell binary without bundling a separate runtime. |

Both prototypes expose only `Open` and `Quit` in version one. The tray stays present when the window closes; quitting the shell does not kill the bridge unless the user explicitly asks for it through the existing harness-stop control.

Why not Electron/Tauri: the web view and tray are the only per-OS code; packaging a whole browser runtime for them contradicts the thin-shell seam. Why not a single cross-platform GUI toolkit: the tray and web view APIs differ enough that a wrapper would itself become the maintained layer, whereas these two skeletons are small enough to audit directly.

## Per-OS responsibilities

- The shell resolves the bridge origin from `ANTON_BRIDGE_URL` or the default `http://127.0.0.1:3742`, and refuses non-loopback values unless the user explicitly configures a tunnel. This is the same rule the MCP server applies to its engine endpoint.
- On launch, the shell starts or detects the bridge exactly as the Mac shell does today: it launches the bundled `anton-bridge` with the same environment (`ANTON_DSH_ROOT`, `ANTON_DSH_HOME`, `ANTON_CONTEXT_PLUGIN_ROOT`, `ANTON_NODE_BINARY`, `ANTON_BRIDGE_CONFIG`, `ANTON_DSH_PROFILE`, and `ANTON_CONTEXT_API_KEY`). The bridge's own single-instance and port-retry logic remain authoritative.
- The window loads the bridge origin. External navigations open in the system browser; same-origin and known sign-in hosts stay in the child web view, matching `AntonWindow.swift`. Downloads and file dialogs are delegated to the platform web view.
- The tray icon reflects the shared state (running/transitioning/stopped/recovery). It offers Open, Harness start/stop, Restart, Recovery and Quit; every action is an HTTP call to the bridge, never a direct process kill.
- Installation paths: Linux uses `$XDG_DATA_HOME/anton` (or `~/.local/share/anton`) and an icon in the application-indicator theme; Windows uses `%LOCALAPPDATA%\Anton` and a Start-menu shortcut. Neither prototype writes to those locations during validation.

## Lifecycle and status

The shell polls `/bridge/api/status` on a timer and applies `applyPollSuccess`/`applyPollFailure` from the core. Three consecutive failures mark the Harness stopped; one failure during a restart does not. Down for more than 60 seconds without a deliberate user stop enters recovery, as decided by `resolveEscalation`. A bridge death within a 300-second window counts toward the three-death threshold, and respawn delay is `min(2^n, 30)` seconds from `bridgeRestartBackoff`. Notification ids are claimed with `claimNotifications` before delivery. Automatic window opens are collapsed by `shouldOpenSurface` (5 seconds).

Before any restart, the shell calls `/bridge/api/busy`. A busy response is shown as a status message and the restart waits or is refused according to the existing bridge contract; the shell never overrides it. The engine restart flag is a one-shot request that the app polls, so a model-choice change restarts only the engine.

## Verification performed

- `swift build` and `swift test` in `AntonCore`: build succeeds, 8 characterization tests pass. The module uses only Foundation and can be built on Linux with the updated conditional manifest; no AppKit/WebKit symbols are referenced.
- The Linux prototype ships `check.sh`, which uses `pkg-config` to report whether WebKitGTK and appindicator headers are present and exits with a clear message when they are not. No GTK compilation is attempted on macOS.
- The Windows prototype ships `validate.sh`, which checks the Rust manifest and source syntax markers offline. No MSBuild or cargo build runs here.
- Both shell scripts are `sh -n` clean and the markdown links in this document point to paths that exist in the repository.

## Follow-ups

- Real-machine verification: compile and launch each shell on a Linux desktop and a Windows machine, then eyeball the window and tray.
- Port the CoreSupervision rules to the exact language of each shell if a Swift runtime is undesirable; keep the boundary-case tests identical.
- Package per-OS bundles and the Go engine/ripwire native builds; see the corresponding Phase 5 items in the implementation plan.
- Exercise sign-in popups, downloads and file pickers against the real platform web views.
