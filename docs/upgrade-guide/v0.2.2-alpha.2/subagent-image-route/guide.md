---
kind: upgrade-guide
description: "Image delivery checks the child's current model route before accepting input."
---

# Check child image delivery after model switches

## Change

Local child image delivery now checks the child's current provider and model rather than its original creation options. Registered Agent request-route guards are checked before model metadata lookup and again before inbox acceptance. If the route changes during the lookup, delivery fails instead of accepting an image based on stale capability information. The `prompt` remote reports `subagent/delivery-unavailable` with a retry message. This change does not install a route policy or constrain external backends.

## Migration

1. If an image prompt fails after switching the child's model, verify that the selected route supports image input and satisfies any registered request-route policy, then retry the message.
2. Confirm the prompt is accepted once the route remains unchanged through capability lookup. If no child model route is selected, image support remains subject to message projection.
