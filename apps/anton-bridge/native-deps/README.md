---
description: Declared native dependencies for Linux and Windows Anton bundles, with an offline dry-run planner.
kind: reference
---

# Native dependencies for Linux and Windows

English

## Purpose

Anton needs a few artifacts beyond the pure-Go c0ntext engine and the Node runtime. `manifest.json` declares them per target: the ONNX runtime shared library, the ONNX model files already bundled in c0ntext.app, the WebView2 bootstrapper on Windows, the WebKitGTK/appindicator system packages on Linux, and the per-target ripwire binary. It records upstream source, license, install path, and a sha256 pin where one is known. Facts about the platform shell stack live in [the platform design document](../../../docs/platform-shell-design.md); this page owns only the artifact manifest.

## Dry run

`./fetch.sh` prints the planned artifacts for all three targets. `./fetch.sh --target linux-amd64` narrows it. The default is a dry run: no network calls, no writes, exit 0. Unpinned artifacts are printed as `sha256=UNPINNED` rather than silently accepted.

`./fetch.sh --download` is a scaffold only. It refuses to proceed until `sha256-pins.json` maps every `target:artifact` to a pinned digest, then exits without downloading. A real downloader will be added when the pins exist; keeping the refusal in place prevents supply-chain drift from an unpinned fetch.

## What is verified versus declared

The ONNX model files are bundled in the c0ntext.app produced by the c0ntext2 build and verified by that build's closure/smoke checks. Every other artifact in the manifest is declared-only: ONNX runtime archives, the WebView2 bootstrapper, distro packages, and the Linux/Windows ripwire binaries have no local verified copy and no pin in this environment. The engine's local ONNX channels additionally need a per-OS native bridge that is not implemented; until then hosted embedding/rerank channels and lexical search cover those platforms.

## Follow-ups

- Compute and pin checksums from official release archives on a connected build machine; populate `sha256-pins.json`.
- Implement the download path in `fetch.sh` against those pins, using the same verified-cache pattern as the Node runtime in the build scripts.
- Implement the per-OS ONNX bridge in the Go engine so the shared library can be used.
- Wire the staged ripwire binaries from the c0ntext repo into each packaging script.
