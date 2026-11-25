# @opencode-console/dsh-plugin

Vendored copy of the `@opencode/console` dsh plugin (`anomalyco/opencode-console-cli`,
built `dsh-plugin.js`, v0.1.15) — the official
[DeepSeek Harness integration](https://opencode.ai/console/integrations/deepseek-harness).
It provides the console credential, workspace policies, MCP servers, skills
sync, and event watches; the harness composition mounts it through the
web-app bundle's `cordis.patch.yml` under the bare name this package
declares.

To update: replace `index.js` from the installed `@opencode/console`
package (whitespace-only trailing cleanup is applied for the tree's
trailing-whitespace gate) and refresh the Go route catalog in
`packages/bundle/web-app/cordis.patch.yml` from the workspace manifest the
plugin syncs (`~/.local/share/opencode-console/deepseek-harness.json`).

Local fix: the `llm-pi-ai/request-headers` listener operates on the header record, matches the OpenCode marker case-insensitively, and replaces any existing session header without case-variant duplicates. Reapply this fix after replacing `index.js` unless the upstream bundle already handles the record correctly; run the focused listener regression tests.
