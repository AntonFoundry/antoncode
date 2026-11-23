# OpenCode Console resources

`opencode-console.js` is the self-contained dsh plugin from
`@opencode/console@0.1.15` (stable, `macos-arm64` install), implementing the
official [DeepSeek Harness integration](https://opencode.ai/console/integrations/deepseek-harness).
The bridge copies it into the active web profile's `plugins/` directory and
writes the managed `opencode-console` block into that profile's
`cordis.patch.yml`: the plugin, its MCP server, the agent-loop injection, one
route-only `llm-pi-ai-console` row, and the `agent-default-model` override.

`opencode-console-routes.json` is the provider catalog the console setup
generated, trimmed to the workspace's `opencode-go` route renamed to
`opencode-console` (32 models, ids unprefixed) and pointed at the OpenCode Go
gateway (`https://opencode.ai/inference/go/anthropic`) that serves the
subscription's models — the plain inference gateway bills pay-as-you-go or
the shared free pool instead. The rename keeps the route id outside the
pi-ai catalog, so the route-only `llm-pi-ai-console` row owns its own
Models-page settings entry instead of colliding with the dormant catalog
`opencode` entry the main `llm-pi-ai` row declares. It speaks
`anthropic-messages`, authenticated through the plugin's read-only
`OPENCODE_CONSOLE_TOKEN` credential with the gate's `x-opencode-client: cli`
header; the bridge mints a fresh `x-opencode-session` per install start. New
sessions start on `hy4-flash-free` (probed working on the Go gateway); the
bridge falls back to the route's first model if that id ever leaves the
catalog. A model the subscription does not cover is rejected by the gateway
with its own "isn't included in OpenCode Go" diagnostic.

The plugin reads its OAuth credential from
`~/.local/share/opencode-console/credential.json`; that file is user data and
is never bundled. A fresh install signs in with
`npx @opencode/console login`.

To update, replace both files from the installed `@opencode/console` package
(keep the `opencode` route only) and keep the managed block's shape in
`apps/anton-bridge/src/profile-migration.ts` in sync.
