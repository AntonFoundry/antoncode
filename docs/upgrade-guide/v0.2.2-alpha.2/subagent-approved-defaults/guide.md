---
kind: upgrade-guide
description: "Subagent model-selection allowlists now apply to inherited and configured child routes."
---

# Approve default subagent model routes

## Change

When subagent model selection is enabled, the Session's approved model list applies to all managed child starts, including workflows and inherited, configured, or automatically selected routes. Previously, omitted model fields or another activation consumer could bypass the list. External backends that cannot disclose an exact effective provider and model now fail closed while the list is active.

## Migration

1. In the subagent model-selection settings, add each `provider` and `model` pair used by the parent and configured child defaults to the approved list, or choose an already approved default. Check `childModel`, `childModelBySession`, and `agentOptions` in any custom `@deepseek-ai/dsh-tool-subagent` composition.
2. For an external backend that cannot disclose its route, use a backend that can specify an approved route, or disable model-selection enforcement only if unrestricted defaults are acceptable.
3. Start a delegation using the intended default and confirm that it starts successfully. If the tool reports that the route is not allowed for the Session, approve that exact provider/model pair or change the default.
