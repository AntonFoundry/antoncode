---
kind: upgrade-guide
description: "Subagent model-selection allowlists now apply to inherited and configured child routes."
---

# Approve default subagent model routes

## Change

When subagent model selection is enabled, the Session's approved model list now applies to every child route, including inherited, configured, and automatically selected routes. Previously, a delegation that omitted its model fields could use a route outside the list. Such delegations now fail before starting a child.

## Migration

1. In the subagent model-selection settings, add each `provider` and `model` pair used by the parent and configured child defaults to the approved list, or choose an already approved default. Check `childModel`, `childModelBySession`, and `agentOptions` in any custom `@deepseek-ai/dsh-tool-subagent` composition.
2. Start a delegation using the intended default and confirm that it starts successfully. If the tool reports that the route is not allowed for the Session, approve that exact provider/model pair or change the default.
