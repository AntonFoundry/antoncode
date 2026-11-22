---
description: Offline artifact contract and packaging steps for Anton on Linux and Windows.
kind: reference
---

# Anton Linux and Windows packaging

English

## Summary

The two packaging scripts assemble an installer INPUT tree from artifacts that were already built elsewhere. They never compile, download, or modify a running system. Verification is fully offline: required files exist and are non-empty, binary formats match the target where `file` can tell, and a deterministic `MANIFEST.sha256` covers every emitted file. A `--verify-only` pass re-checks an existing tree without writing to it.

This is the final offline step of Phase 5. Real compilation and launch on Linux/Windows remain real-machine steps.

## Artifact contract

Both scripts take `--staging DIR` (inputs) and `--output DIR` (result), plus `--target` and `--verify-only` / `--strict-arch`.

### Linux (`scripts/build-anton-linux.sh`)

Required staging inputs, all non-empty:

| Path in staging | Meaning |
|---|---|
| `anton-bridge` | compiled bridge binary for the target |
| `node/bin/node` | Node runtime |
| `harness/` | harness `lib` tree (contains `apps/cli/lib/bin.js`) |
| `c0ntext-engine` | cross-compiled c0ntext engine |
| `c0ntext-models/` | the two model dirs with `model_quantized.onnx` + `tokenizer.json` |
| `ripwire-<target>` | ripwire binary (`linux-amd64` or `linux-arm64`) |
| `anton-shell` | compiled WebKitGTK shell from `linux/` |

Emits `<output>/opt/anton/{bin,lib,share/c0ntext,share/applications}`, a POSIX `ANTON-LAUNCHER` at the output root, an `anton.desktop` entry, and `MANIFEST.sha256`. The launcher sets `ANTON_DSH_ROOT`, `ANTON_NODE_BINARY`, `ANTON_CONTEXT_PLUGIN_ROOT`, `ANTON_BRIDGE_CONFIG` and `RIPWIRE_BIN`, then execs the native shell.

### Windows (`scripts/build-anton-windows.sh`)

Required staging inputs, all non-empty:

| Path in staging | Meaning |
|---|---|
| `anton-bridge.exe`, `anton-shell.exe`, `WebView2Loader.dll` | compiled bridge, WebView2 shell, WebView2 loader |
| `node.exe` | Node runtime |
| `harness/` | harness `lib` tree |
| `c0ntext-engine.exe` | cross-compiled engine |
| `c0ntext-models/` | model dirs as above |
| `ripwire.exe` | ripwire binary for Windows |

Emits `<output>/Anton/{Anton.exe,WebView2Loader.dll,node.exe,resources/...}` plus `MANIFEST.sha256`. This is an installer INPUT tree, not a signed MSI/MSIX.

## Verification

`apps/anton-bridge/tests/packaging.spec.sh` builds synthetic staging trees from harmless placeholder files, assembles both targets, runs `--verify-only`, and asserts that a changed file and a deleted file are detected. Run it with `sh apps/anton-bridge/tests/packaging.spec.sh`; it needs only `sh`, `python3` and `file`, makes no network calls, and cleans up its temporary directory.

In normal mode a binary whose format `file` cannot classify produces a warning; `WARN arch not checkable`. Pass `--strict-arch` to make that an error for release packaging. A wrong detected architecture is always an error.

## Real-machine steps still required

1. Compile the native shells on their target OS: `meson` + WebKitGTK/appindicator on Linux, `cargo` + WebView2/Win32 on Windows (see `linux/README.md` and `windows/README.md`).
2. Obtain the native dependencies listed in `native-deps/manifest.json`, verify each published checksum, and place them in the staging tree. Downloads are disabled until checksum pins exist; the offline planner is `native-deps/fetch.sh`.
3. Stage verified ripwire binaries with `c0ntext/scripts/build-ripwire.sh` and `verify-ripwire-artifacts.sh` (see `c0ntext/docs/ripwire-packaging.md`).
4. Assemble the tree with the appropriate script, run `--verify-only`, then build the real installer (e.g. `.deb`/AppImage/tar.gz for Linux, MSI/MSIX for Windows) with target OS tooling.
5. Launch on real Linux and Windows machines and verify window, web view, tray, downloads and sign-in. None of this happened in this repository.

## Known limitations

- Local ONNX inference is unavailable in the no-cgo cross-builds; hosted embed/rerank channels work, and the engine degrades to lexical search otherwise. A per-OS ONNX runtime bridge is a separate follow-up.
- The Windows shell prototype does not yet implement the full status/notification loop that the Linux shell ports from Swift `AntonCore`.
- No real Linux/Windows compile, rendering, or UI test was performed here; the shell sources are syntax/shape-verified and the packaging scripts are verified with placeholders only.
