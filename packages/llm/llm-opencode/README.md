---
description: "OpenCode model generation through the local CLI, service, or direct Zen transports."
kind: "package-reference"
---

# @deepseek-ai/dsh-llm-opencode

English

## Summary

Set `transport: service` on the `llm-opencode` profile entry to reuse the running OpenCode service and its saved login. Anton reads the local service registration and Basic password; OpenCode owns the hosted OAuth credentials and refresh. This mode bypasses direct gateway credentials, direct catalog polling, and anonymous gateway fallback. No additional Harness login or Console key is needed.

Set `transport: cli` to generate through the local `opencode run --format json --standalone --agent anton-harness-cli` command. This transport serves OpenCode's free models, including tool-capable turns, with no Zen key or login. Each turn sends the complete Harness transcript on stdin, with offered Harness tools described by the fenced text protocol from `zen-gate.ts`. Fenced calls return to the Harness as tool-call chunks and run only through Harness tools. `transport: auto`, the default, retains credential-based routing.

## Use this package

The service generates text through `/api/session/:id/generate`. Offered Harness tools are included as text schemas; fenced calls return to the Harness tool executor, and their results are included in the next request. OpenCode's agent loop and tools are not invoked. Image attachments are rejected because this service endpoint accepts text.

The CLI transport invokes `opencode run` with the Harness transcript on stdin. The generated agent requires `ask` permission for every tool, and `opencode run` rejects every ask automatically; a generated plugin also throws from `tool.execute.before`. OpenCode's native tools must never run — two independent guards keep their declarations on the request while blocking execution. A turn that ends with a blocked native call and no fenced call fails with `SERVER`, so the Harness retry policy decides whether to try again. The private project directory holding that configuration is created lazily and removed by `OpenCodeCliAdapter.dispose`. Model discovery reads `opencode api --standalone get /api/model` (OpenCode 2.x) and lists active, zero-cost `opencode` models.

For tool-capable service use, copy [the backend agent](examples/anton-harness.md) to `~/.config/opencode/agents/anton-harness.md` and [the companion plugin](examples/anton-harness.ts) to `~/.config/opencode/plugins/anton-harness.ts`, then set `agent: anton-harness` alongside `transport: service`. The companion appends Harness delegation instructions for that agent and sets `tool_choice: none` on its transient-generation HTTP requests. Native declarations remain present, but the model requests Harness tools through fenced text, which the adapter parses and the Harness executes. OpenCode transient generation returns only text and discards native tool calls; without the companion, a native call can appear as an empty response or an introductory sentence. Other agents and primary, title, and compaction requests keep their normal behavior.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

## Understand the implementation

Not mounted by the shipped composition: OpenCode models come from the official [Console integration](https://opencode.ai/console/integrations/deepseek-harness) plugin, whose workspace routes serve free and paid models with native tool schemas. This package stays an opt-in row (`dsh plugin --profile <name> add @deepseek-ai/dsh-llm-opencode`) for deployments that want the local-service or direct-Zen transports.

This provider registers `opencode-free` and `opencode-console` on `ctx.llm`. The free route picks one of three transports per request. A logged-in Zen workspace session (device-flow OAuth via `dsh opencode-login` or the Models-page Log in button, approved once in the browser and stored as JSON in the credentials seam under `OPENCODE_ZEN_OAUTH` with silent refresh) selects the direct inference gateway at `https://opencode.ai/inference/openai/v1` with workspace identity (workspace discovery, paid models, and zero-cost turns where the gateway admits this client); zero-cost turns additionally take the free-tier gate (client-identity headers, a fixed marker with flattened history, and a fenced text tool protocol parsed back into Harness tool calls). The `opencode-console` route uses the same stored workspace session against the Console Go gateway at `https://opencode.ai/inference/go/openai/v1` and the models.dev `opencode-go` catalog, so a Go subscriber can select paid and Go models in the bundled app without an API key or an external setup command. A zero-cost model listed in both catalogs (for example `hy4-flash-free`) is recognized as free on this route too: it takes the same free-tier client headers, body shaping, and fenced text-tool parsing as the free route, so its tool calls become Harness tool calls instead of literal chat text. Without a session this route still lists the public `opencode-go` catalog; generation fails loud with the Models-page login guidance, and the route never falls back to the free tier. An explicit `transport: service` or `transport: cli` configuration serves discovery and generation through that transport instead. A stored Zen bearer key (`OPENCODE_API_KEY` by default, resolved per request through the credential seam or the environment) selects direct OpenCode Zen generation — the models.dev `opencode` free tier over `https://opencode.ai/zen/v1` with the Harness's own tool schemas, so returned tool calls come back to the Harness and execute through Harness tools, never through OpenCode's local agent loop. Without either, the free route serves the user's own OpenCode service (discovered from `OPENCODE_SERVER_URL`, the CLI state-home `service.json`, or live `opencode service status`, auto-started by default; Basic password from its registration file with `OPENCODE_SERVER_PASSWORD` as fallback) through transient text generation. When no service is reachable either, the request falls through to anonymous direct and surfaces the gateway's real verdict instead of a misleading transport error. No Zen API key is required for the service path.

Direct requests carry OpenCode's client identity with real Harness identifiers: `x-opencode-session-id` always, plus `x-opencode-session`, `x-opencode-request` (the latest user message id), `x-opencode-client`, and an `opencode/harness` User-Agent. The service lists zero-cost models; the Harness model picker exposes each advertised reasoning variant, including `xhigh` as Extra High. On direct, model facts come from the models.dev `opencode` catalog: exact advertised effort values with no forced default, and per-model wire protocol (Muse Spark serves Responses only; chat-completions for it is a hard 500).

Generation uses `POST /api/session/:id/generate` on the service path. The Harness owns its agent turn and does not invoke OpenCode's `/prompt` agent loop. A service without transient generation fails rather than silently switching to OpenCode tool execution. A missing service leaves the model list empty until discovery succeeds; an incorrect service password produces `AUTH`.

The `llm-opencode:` settings section accepts `transport`, `agent`, `serverURL`, `username`, `serviceFile`, `passwordFile`, `passwordEnv`, `autoStart`, `directory`, `displayName`, `apiKeyEnv`, `oauthRef`, `zenBaseURL`, `inferenceBaseURL`, `consoleBaseURL`, `consoleDisplayName`, `catalogURL`, `catalogRefreshMs`, `maxTokens`, `defaultContextWindow`, `requestTimeoutMs`, `retryPolicy`, `executable`, and `discoveryTimeoutMs`. Set `autoStart: false` to require a separately running service. Connection facts resolve for each request so restarting the OpenCode service does not require restarting Harness. The direct catalog refreshes at mount and on `catalogRefreshMs` (eight hours by default); a failed refresh keeps the last good snapshot.

Authentication failures on this route name their fix in the failed turn: anonymous rejections point at login (`dsh opencode-login` or the Models-page button), a rejected workspace session at re-running it, and a rejected bearer key at the stored key or login. UI-driven login runs the same device flow server-side (`ZenLoginFlow`, provided as `ctx.opencodeOAuth`) and persists through the credentials seam — the CLI stays for headless use.

### Settings specific to the CLI transport

- `transport: 'cli'` — selects the CLI transport (also set via `OPENCODE_TRANSPORT=cli`).
- `executable` — explicit path to the `opencode` binary; when absent, the adapter searches `PATH`, `~/.opencode/bin/opencode`, `/opt/homebrew/bin/opencode`, and `/usr/local/bin/opencode` before falling back to bare `opencode`.
- `discoveryTimeoutMs` — ceiling for one `opencode api --standalone get /api/model` discovery command (default `30000` ms).

## Model Experience

### Direct and service requests

#### What the model sees

Keyed direct requests carry Harness system text, history, and tool definitions through the catalog-selected chat-completions or Responses protocol. Service requests carry system text, complete history, and offered tools as a text prompt to `/api/session/:id/generate`; past tool traffic is quoted. The configured companion adds backend delegation guidance and disables native tool selection so fenced calls return to the Harness executor. Zero-cost OAuth requests use the fixed developer marker and flattened user history in [`src/zen-gate.ts`](src/zen-gate.ts), with tool definitions appended as a fenced text protocol; title and compaction requests skip that tool protocol. The same parser also recognizes models' native `<tool_calls:NONCE><tool_call:NONCE>…</tool_call:NONCE></tool_calls:NONCE>` text syntax, both `<arg_key>/<arg_value>` pairs and a `name {json}` argument object; native argument text is coerced to the type its tool schema declares. A body may also be a JSON array of envelopes, and intact envelopes are salvaged when a template mangles the first entry of such an array or truncates the call before its closing tag. DeepSeek's DSML tool-call tags written as text are rewritten into the same native form, and the close scan walks JSON string state so a tag quoted inside an argument is argument text. Identical calls in one reply are collapsed to one and a reply yields at most 32 calls, so a chat template that falls into a repetition loop cannot flood the turn with invalid calls or literal call text in chat.

#### Token effect

Text-mode tool definitions and quoted historical tool traffic consume prompt tokens as ordinary text. A complete history is resent on each request; the service response does not provide separate usage or reasoning blocks. Direct responses report the usage supplied by their protocol translator.

#### KV Cache effect

Cache reuse depends on the selected Zen gateway or OpenCode service and model. Switching transports or changing the flattened history, tool protocol, or system text changes the serialized prefix and can prevent reuse.

### CLI transport

#### What the model sees

Each turn sends the full Harness transcript on stdin to a fresh `opencode run --format json --standalone --agent anton-harness-cli` invocation. The agent's system prompt (written to a private project directory) instructs the model to reply in plain text or request a Harness tool with a fenced ```tool block. The offered Harness tools are appended to the system prompt as fenced ```tool JSON definitions. The model answers with the same fence grammar, which the adapter parses back into Harness tool-call chunks. Native OpenCode tool declarations are present on the request but blocked by two independent guards: the generated agent requires `ask` permission for every tool (which `opencode run` rejects automatically), and a generated plugin throws from `tool.execute.before`.

#### Token effect

The complete transcript is resent on every turn; tool definitions ride the system prompt as fenced text. The CLI's JSON stream includes optional `step_finish` events carrying token usage (input, output, reasoning, cache). No separate reasoning block is provided by the CLI; any reasoning text arrives as `reasoning` events and is yielded as a reasoning block before the text block.

#### KV Cache effect

Each `opencode run` invocation is a fresh OpenCode session; the server sees no history from previous turns. KV cache reuse is therefore limited to what the model's own context window retains within a single turn.

## Known Limitations and Deferred Work

- The transient generation API accepts text rather than Harness tool schemas or image attachments. Service turns carry tool schemas through the text protocol and require the backend agent and companion described above. Image attachments are rejected.
- Live-verified 2026-10-16: the inference gateway answers `FreeTierError` to harness-runtime requests even with a valid workspace session, byte-exact client headers, catalog-correct protocol, and gate-shaped bodies on both wire protocols — only genuine OpenCode network stacks pass the client check. The local-service path therefore remains the working free path (text-only); the workspace session still owns discovery narrowing, paid-model turns, silent refresh, and exact failure guidance.
- Automatic startup searches `PATH`, `~/.opencode/bin`, and the usual Homebrew executable locations; `OPENCODE_EXECUTABLE` can name another path. If the CLI is absent, start the service separately or configure a reachable `serverURL`. The provider does not stop the service.
- The CLI transport requires the OpenCode CLI installed locally. It does not support image attachments. Each turn is a fresh OpenCode session with no cross-turn KV cache. A turn that ends with a blocked native tool and no fenced call fails with `SERVER`; the Harness retry policy governs retries.

### Dev Note

- See the module JSDoc for the owning contract and its rationale.