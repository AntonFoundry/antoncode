---
description: "Authenticated Remote methods for OpenCode Zen, OpenCode Console, and Claude subscription sign-in from the Models page."
kind: "package-reference"
---

# @deepseek-ai/dsh-api-oauth-controller

English

## Summary

Start OpenCode Zen, OpenCode Console, or Claude subscription sign-in from the Models page and follow its progress without moving stored credentials into the browser. Zen and Claude attempts live in the provider plugins; the Console device flow lives here and writes the signed-in credential to the `@opencode/console` data directory, where the vendored Console plugin picks it up on its next sync. The browser receives device codes, approval links, workspace choices, and terminal status.

## Table of Contents

- [Use this package](#use-this-package)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

## Use this package

The Web composition mounts this controller beside the OpenCode and Claude LLM plugins. The `oauth` namespace starts, inspects, completes, and cancels their Host-owned login flows, plus the Console flow this package owns (`startOpencodeConsole` and friends). An unknown login ID is rejected, and a missing provider flow is reported as unavailable. The Models page calls these methods through its operations layer. A Console sign-in replaces the workspace credential the Console plugin serves, so the `opencode-console` provider row re-syncs without a restart; a key stored under the row's credential reference takes precedence over that sign-in until it is removed.

## Model Experience

None, as sign-in changes Host credentials without adding model-visible content to a Session.

#### KV Cache effect

No direct effect; a later model request uses the selected provider's own credential handling.

## Known Limitations and Deferred Work

- Login attempts live in the Host process and do not survive a restart; start a new attempt after reconnecting to a restarted Host.
- The Console flow signs in through `https://opencode.ai/console`; a self-hosted Console needs its own deployment work.
- The Console flow cannot log out from the app: removing the stored workspace sign-in still goes through `npx @opencode/console logout`.

### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
