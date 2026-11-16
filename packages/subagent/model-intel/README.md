---
description: "Load advisory model-strength data and select adapter-eligible approved child routes."
kind: "package-reference"
---

# @deepseek-ai/dsh-model-intel

English

## Summary

Choose an adapter-eligible child route using an existing advisory model-strength datasheet. The service loads `$DSH_HOME/model-intel.json` at startup and makes no web requests or model calls. Research and automatic refresh are unavailable, so the data may be outdated.

## Configuration

| Key | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Allow the resolver to select a route. |
| `researchIntervalHours` | `168` | Retained for configuration compatibility; no research runs. |
| `checkIntervalMinutes` | `30` | Retained for configuration compatibility; no research runs. |
| `researchRoute` | `''` | Retained for configuration compatibility; no research model is called. |

To update the data, prepare a JSON object with `fetchedAt` (an ISO-8601 timestamp) and `entries` (objects containing exact `provider` and `model` ids and optional 0–100 `reasoning`, `coding`, `agentic`, and `speed` scores). Back up the existing file, replace `$DSH_HOME/model-intel.json` with the reviewed data, and restart the service to load it. Do not put credentials in the datasheet.

## Auto routing

A delegation tool configured with `childModel: auto` (or a per-session `childModelBySession` value of `auto`) asks this service. Datasheet entries are scored against the delegation's task text (keyword axes: reasoning / coding / agentic / speed, dominant axis weighted 2x). Only exact routes approved for the Session are eligible; providers must have a registered adapter in the optional LLM service and must not report `authConfigured: false`. If the LLM service is absent, no route is selected. `true` or omitted authentication metadata permits advisory ranking but does not establish working authentication, model availability, or readiness; the caller and adapter still own dispatch-time validation. The resolver never reads credentials, settings.yaml, or environment keys. If no eligible entry or approval exists, the caller falls back to configured or parent defaults; an active Session policy still rejects a fallback outside its approved routes.

## Model Experience

### Child-route selection

#### What the model sees

Ordinary Session models receive no added prompt from this service. `auto` changes the delegated child's provider/model selection. When composed with [subagent model discovery](../tool-subagent/README.md#model-selection-and-discovery), exact-route queries can show the datasheet's dated scores as unverified advice.

#### Token effect

Resolving a route makes no model call; selected child runs incur their route's normal costs. Discovery results add the advisory scores to the calling Session's tool-result history.

#### KV Cache effect

Route selection can change which provider handles a child; the resolver itself does not alter that child's prompt prefix.

## Known Limitations and Deferred Work

- The service neither refreshes the datasheet nor offers a research trigger. Existing datasheets can become stale; establishing auditable model-call logging is required before research can resume.
- Provider availability uses the current `listProviders()` registration metadata on each resolution; adapters may retain authentication metadata until re-registration. No authentication probe or model-catalog lookup runs.
- Datasheet scores have no cross-source verification or confidence weighting and must not be treated as authoritative.

### Dev Note

- See the module JSDoc for the owning contract.
