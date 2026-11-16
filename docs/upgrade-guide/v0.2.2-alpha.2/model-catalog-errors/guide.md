---
kind: upgrade-guide
description: "Model metadata resolution no longer hides adapter failures behind live catalog entries."
---

# Handle model metadata lookup failures

## Change

`LlmRuntime.resolveModelInfo()` and callers that preflight model routes no longer substitute live catalog metadata when an adapter reports an authentication, configuration, cancellation, or other non-`UNKNOWN_MODEL` failure. Previously, any such failure could be hidden when the live catalog contained the same model id. An exact live catalog entry can still supply metadata when the adapter reports `UNKNOWN_MODEL`.

## Migration

1. Update callers of `resolveModelInfo()` or `resolveCallConfig()` to handle the adapter's reported failure rather than assuming catalog membership guarantees a usable model. Address authentication or configuration errors in the affected provider's settings; retry cancellation only after a new request is initiated.
2. For a custom adapter that cannot describe a model id, reject its `resolveModel()` call with `LlmError` code `UNKNOWN_MODEL` if live catalog fallback is intended. Do not use that code for authentication or configuration failures.
3. Resolve the intended provider and model again and confirm the lookup succeeds or reports the actual failure. Catalog membership remains advisory and does not guarantee dispatch availability.
