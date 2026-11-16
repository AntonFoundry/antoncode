---
kind: upgrade-guide
description: "Subagent model-selection settings distinguish routes containing embedded NUL characters."
---

# Check subagent route identity after upgrading

## Change

Subagent model-selection settings now compare each provider and model as an exact pair. Earlier builds could treat distinct pairs as equal when either identifier contained an embedded NUL character. This could reject distinct configured routes as duplicates or prevent a changed policy from being recorded.

## Migration

1. If `allowedModels` in the `@deepseek-ai/dsh-tool-subagent/model-selection-settings` configuration contains embedded NUL characters, upgrade every runtime that reads or updates those settings before relying on distinct routes. Earlier builds do not distinguish every such pair.
2. Inspect the effective approved routes after upgrading and confirm each provider/model pair matches the intended Settings. No Session log rewrite is required.
