---
kind: upgrade-guide
description: "Subagent model-selection allowlists apply to child starts, live switches, and parent-to-child continuations."
---

# Approve default subagent model routes

## Change

When subagent model selection is enabled, the Session's approved model list applies to all managed child starts, including workflows and inherited, configured, or automatically selected routes. Previously, omitted model fields or another activation consumer could bypass the list. External backends that cannot disclose an exact effective provider and model now fail closed while the list is active. An ancestor's request to switch a live child's model also requires a route approved for the child's live direct parent; a missing direct parent rejects the switch while selection is enabled. Parent-to-child Queue and Steer messages, including cold resume, now require the child's current route to remain approved until inbox acceptance. These checks do not constrain later model dispatch or retry failover.

## Migration

1. In the subagent model-selection settings, add each `provider` and `model` pair used by the parent and configured child defaults to the approved list, or choose an already approved default. Check `childModel`, `childModelBySession`, and `agentOptions` in any custom `@deepseek-ai/dsh-tool-subagent` composition.
2. For an external backend that cannot disclose its route, use a backend that can specify an approved route, or disable model-selection enforcement only if unrestricted defaults are acceptable.
3. Start a delegation using the intended default and confirm that it starts successfully. If a child start, `set_agent_model`, or parent-to-child continuation reports that the route is not allowed, approve that exact provider/model pair for the direct parent or choose an approved route. Keep the direct parent running until a live model switch or continuation is accepted.
