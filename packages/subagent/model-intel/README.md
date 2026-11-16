---
description: "Load advisory model-strength data and select credential-backed approved child routes."
kind: "package-reference"
---

# @deepseek-ai/dsh-model-intel

English

## Summary

Choose a credential-backed child route using an existing advisory model-strength datasheet. The service loads `$DSH_HOME/model-intel.json` at startup and makes no web requests or model calls. Research and automatic refresh are unavailable, so the data may be outdated.

## Configuration

| Key | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Allow the resolver to select a route. |
| `researchIntervalHours` | `168` | Retained for configuration compatibility; no research runs. |
| `checkIntervalMinutes` | `30` | Retained for configuration compatibility; no research runs. |
| `researchRoute` | `''` | Retained for configuration compatibility; no research model is called. |

To update the data, prepare a JSON object with `fetchedAt` (an ISO-8601 timestamp) and `entries` (objects containing exact `provider` and `model` ids and optional 0–100 `reasoning`, `coding`, `agentic`, and `speed` scores). Back up the existing file, replace `$DSH_HOME/model-intel.json` with the reviewed data, and restart the service to load it. Do not put credentials in the datasheet.

## Auto routing

A delegation tool configured with `childModel: auto` (or a per-session `childModelBySession` value of `auto`) asks this service. Datasheet entries are scored against the delegation's task text (keyword axes: reasoning / coding / agentic / speed, dominant axis weighted 2x). Only exact routes approved for the Session are eligible; providers whose credential does not resolve are skipped. If no eligible entry or approval exists, the caller falls back to configured or parent defaults; an active Session policy still rejects a fallback outside its approved routes.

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
- Credential verdicts cache for three hours; a key added mid-window is picked up on the next check rather than instantly.
- Datasheet scores have no cross-source verification or confidence weighting and must not be treated as authoritative.

### Dev Note

- See the module JSDoc for the owning contract.
