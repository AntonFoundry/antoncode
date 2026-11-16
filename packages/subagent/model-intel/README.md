---
description: "Load advisory model-strength data and select adapter-eligible approved child routes."
kind: "package-reference"
---

# @deepseek-ai/dsh-model-intel

English

## Summary

Choose an adapter-eligible child route using advisory model-strength data. At startup the service loads `$DSH_HOME/model-intel.json` and an optional validated `$DSH_HOME/model-intel-research.json` sidecar. It makes no web requests or model calls itself. The separate [explicit-source refresh plugin](../tool-subagent/README.md#refresh-capability-evidence) can create a research Session when configured; automatic acquisition is unavailable.

## Table of Contents

- [Configuration](#configuration)
- [Research sidecar](#research-sidecar)
- [Auto routing](#auto-routing)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

## Configuration

| Key | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Allow the resolver to select a route. |
| `researchIntervalHours` | `168` | Retained for configuration compatibility; no research runs. |
| `checkIntervalMinutes` | `30` | Retained for configuration compatibility; no research runs. |
| `researchRoute` | `''` | Retained for configuration compatibility; no research model is called. |
| `researchMaxSourceAgeHours` | `168` | Maximum age of every sidecar source in hours. |
| `researchMaxSidecarBytes` | `1000000` | Maximum sidecar size in bytes. |
| `researchMaxSources` | `32` | Maximum number of sidecar sources. |
| `researchMaxEntries` | `128` | Maximum number of sidecar route assessments. |

To update the data, prepare a JSON object with `fetchedAt` (an ISO-8601 timestamp) and `entries` (objects containing exact `provider` and `model` ids and optional 0–100 `reasoning`, `coding`, `agentic`, and `speed` scores). Back up the existing file, replace `$DSH_HOME/model-intel.json` with the reviewed data, and restart the service to load it. Do not put credentials in the datasheet.

## Research sidecar

The optional version-1 sidecar carries its research Session ID, researcher route, generation timestamp, dated source URLs, and assessments citing those URLs. The loader rejects the complete sidecar on invalid fields, missing or duplicate routes, unknown citations, invalid scores, future timestamps, stale sources, or configured size/count limits. Manual routes win in full over matching research routes. Fresh sidecar-only routes follow manual entries; expiry is checked on every read. Because discovery exposes one sheet date, the merged date is the oldest included manual date or cited source date, or unknown when the manual date is unknown.

The optional [refresh plugin](../tool-subagent/README.md#refresh-capability-evidence) checks `researchReadLimits()` and calls `refreshResearchSidecar()` after committing the fixed sidecar path. Explicit reload failures throw and preserve the previous snapshot; a newer reload supersedes an older in-flight reload even if the newer reload fails. Startup treats a missing or invalid optional sidecar as unavailable. The sidecar is not monitored for external changes. Neither the refresh plugin nor this loader automatically fetches evidence or schedules research.

## Auto routing

A delegation tool configured with `childModel: auto` (or a per-session `childModelBySession` value of `auto`) asks this service. The task's dominant keyword axis (reasoning / coding / agentic / speed) is selected by weighted keyword-hit count; tied axes use that order. Candidates are ranked solely by their valid 0–100 score on that axis; unrelated axes do not affect ranking. Unknown or invalid dominant-axis scores exclude a candidate rather than count as zero, and equal scores retain datasheet order. With no matched task axis, no route is selected. Only exact routes approved for the Session are eligible; providers must have a registered adapter in the optional LLM service and must not report `authConfigured: false`. If the LLM service is absent, no route is selected. `true` or omitted authentication metadata permits advisory ranking but does not establish working authentication, model availability, or readiness; the caller and adapter still own dispatch-time validation. The resolver never reads credentials, settings.yaml, or environment keys. If no eligible entry or approval exists, the caller falls back to configured or parent defaults; an active Session policy still rejects a fallback outside its approved routes.

`rankAutoRoutes(taskText, allowedRoutes)` returns the complete ordered, detached list using these same rules; duplicate provider/model pairs appear once at their highest valid score. `resolveAutoRoute` still returns only the first pair, or `undefined` when the list is empty. The ranked list is a point-in-time suggestion, not an authorization or readiness guarantee: a consumer must recheck its current policy and lifecycle before probing or starting a candidate. No automatic fallback or metadata probe is performed by this service.

## Model Experience

### Child-route selection

#### What the model sees

Ordinary Session models receive no added prompt from this service. `auto` changes the delegated child's provider/model selection. When composed with [subagent model discovery](../tool-subagent/README.md#model-selection-and-discovery), exact-route queries can show the datasheet's dated scores as unverified advice.

#### Token effect

Resolving a route makes no model call; selected child runs incur their route's normal costs. Discovery results add the advisory scores to the calling Session's tool-result history.

#### KV Cache effect

Route selection can change which provider handles a child; the resolver itself does not alter that child's prompt prefix.

## Known Limitations and Deferred Work

- Research requires the optional explicit-source refresh plugin or another authorized host integration. There is no scheduler or automatic evidence acquisition, and existing data can become stale.
- Provider availability uses the current `listProviders()` registration metadata on each resolution; adapters may retain authentication metadata until re-registration. No authentication probe or model-catalog lookup runs.
- Datasheet scores have no cross-source verification or confidence weighting and must not be treated as authoritative.

### Dev Note

- See the module JSDoc for the owning contract.
