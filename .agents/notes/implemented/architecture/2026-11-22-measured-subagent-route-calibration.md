# Agent Note: Measured subagent route calibration

Status: implemented

## Problem

`list_subagent_models` reports web-research strength estimates from `model-intel` as advisory scores, and `auto` delegation ranks routes by those estimates. They are unverified and cannot answer how a route actually performs on this harness. A benchmark must measure the same adapters subagents use, store evidence with uncertainty, and leave existing behavior unchanged when no measurement exists.

## Decision

A versioned 24-task set (`calibration-v1`) lives in `packages/subagent/model-intel/src/calibration-tasks.ts`. Each task checks one deterministic property of a complete response: an ordered stub-tool call with valid JSON arguments, execution of a generated function against fixed cases, an exact reasoning answer, or a strict output format. Three difficulty tiers label each task.

The runner uses `ctx.llm` directly, the same service adapters expose to subagents, with a per-provider concurrency cap and a per-call request budget. It classifies thrown failures into stable infrastructure classes (rate limit, quota, auth, unavailable, timeout, aborted); infrastructure failures never count as model failures. A segment that produces no scored tasks does not replace an earlier record. Progress files in the harness home make runs resumable across calls.

One JSON document under `$DSH_HOME/model-intel-calibration.json` holds records keyed by provider, model, effort, and task set version. Each record carries per-axis pass rates with Wilson 95% intervals, sample counts, median latency, tokens, infrastructure failures, and `measuredAt`. `ModelIntelService` reads fresh records on mount, exposes them to discovery, and optionally prefers measured pass rates over advisory scores in `rankAutoRoutes`; `speed` stays advisory because the task set has no speed axis. Records expire after a validated 14-day default.

The `calibrate_models` tool is a function plugin in `dsh-model-intel/calibration-tool`, mounted through an opt-in row in the base bundle. The row ships disabled, so no profile makes model calls without an explicit patch. No process-global singleton owns runner state: each invocation holds its own active flag and per-route progress file.

## Alternatives considered

**A new calibration plugin package.** Rejected: the task data, store, and ranking all belong to model intelligence, and only `list_subagent_models` consumes the output. A separate package would add a service seam with one consumer.

**Store records in the research sidecar.** Rejected: research and measurement have different validation, expiry, and evidence sources; mixing them would force one expiry policy on both and overwrite advisory data on every run.

**Launch through a package bin.** Rejected by the application-launch rule: the operation is an ordinary Cordis tool on the host composition, mounted by a profile patch, not a second executable.

## Consequences

Discovery output grows by one measured line per exact route when a fresh record exists; research and effort lines stay unchanged. Calibration calls make real provider requests and can incur cost, so the row is disabled in the shipped base composition and each call is bounded by `maxRequests`. Measured ranking can reorder `auto` candidates relative to advisory ranking until a record expires; an expired record restores advisory behavior without deleting stored data. Runner, store, and checker tests cover classification, resume, expiry, and discovery output without network calls.
