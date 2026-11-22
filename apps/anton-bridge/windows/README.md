# Anton Windows shell prototype

A thin Rust shell that shows the bridge Web UI in a WebView2 window and exposes Open/Quit from a Win32 `Shell_NotifyIcon` tray icon. Supervision, status, recovery and busy handling stay in the Bun bridge; this binary only draws the window and tray and forwards clicks to the bridge API.

## Why Rust

Rust links WebView2 and the Win32 tray into one binary without adding a language runtime. The `webview2` crate (MIT/Apache-2.0) wraps Microsoft's supported web view, and the `windows` crate (MIT/Apache-2.0) exposes `Shell_NotifyIconW`. The WebView2 runtime is proprietary but ships with Windows 11 and is available as a redistributable for Windows 10; the shell does not vendor it.

## Prerequisites

- Windows 10/11 with the WebView2 runtime installed
- Rust stable with the `x86_64-pc-windows-msvc` target and the MSVC build tools
- No other system library: both crates are declared in `Cargo.toml`

## Validation and build

Run `sh validate.sh` here. It checks the manifest, parses `Cargo.toml` with Python's `tomllib`, asks `rustfmt` to parse `src/main.rs`, and never invokes cargo or MSBuild. On a Windows machine the real build is `cargo build --release`.

Set `ANTON_BRIDGE_URL` to override the default `http://127.0.0.1:3742`. The binary expects the bridge to be running; it does not start the bridge itself.

## Status

This is a scaffold. The window, web view and tray wiring are source-complete, but no rendering test has run on Windows. The status-rule thresholds in the design document are shared with `AntonCore`; a Swift shell can link the module directly, and this Rust shell ports the same constants when the poll loop is implemented.
