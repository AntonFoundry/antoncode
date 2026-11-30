---
kind: upgrade-guide
description: "Model selection preserves history instead of requiring compaction on the previous provider."
---

# Model selection is independent of compaction

## Change

Previously, automatic compaction could reject a provider/model switch with `MODEL_SWITCH_COMPACTION_FAILED` before the destination request, including when the previous provider was rate-limited. Selecting another model now preserves history without a compaction prerequisite. Ordinary request-stage pressure checks and provider-confirmed overflow recovery still manage capacity, using the committed destination route unless an explicit summary target is configured.

## Migration

1. No configuration changes are required. Retry the model selection in the existing conversation.
2. Confirm that the next request uses the selected provider. An unavailable previous provider no longer blocks selection through a summarization request.
3. If you explicitly configured `summarizationProvider` and `summarizationModel` in the `compaction-basic` entry, keep that pair usable or remove both fields to summarize on the conversation's current route.
