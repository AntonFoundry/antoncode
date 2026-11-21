---
description: "Inspect and control Anton runtime health through its out-of-process supervisor."
kind: "package-reference"
---

# @deepseek-ai/dsh-tool-anton-lifecycle

English

## Summary

Inspect Anton runtime health and request start, stop, or restart through the Anton Bridge supervisor. Each operation has a bounded HTTP request and reports transport failures. Stop and restart terminate the calling runtime when they run, so they may end the model turn without a normal result; while other work runs in any workspace they wait instead.

## Table of Contents

- [Understand the implementation](#understand-the-implementation)
- [What it does](#what-it-does)
- [Configuration](#configuration)
- [Export shape](#export-shape)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

## Understand the implementation

Model-facing lifecycle controls for an Anton deployment. The plugin registers `anton_status`, `anton_start`, `anton_stop`, and `anton_restart`; each makes a bounded HTTP request to the out-of-process Anton Bridge supervisor.

## What it does

The bridge owns the harness child process and the local c0ntext engine. This package does not spawn or supervise either service itself. `anton_status` reports health, `anton_start` starts the runtime, and `anton_stop` / `anton_restart` ask the supervisor to terminate the current runtime process. Stop and restart intentionally end the current model turn when the bridge carries them out; a rendered result normally means the request was refused or the bridge became unreachable.

Stop and restart never kill other running work. The bridge asks the Harness what runs in every workspace (turns, subagents, background jobs; see the [activity report](../../api/workspace-controller/README.md#activity-report)) and, when anything does, queues the change and answers at once, so the tool returns `status: "waiting"` with what it waits on instead of ending the turn. The queued change runs by itself when nothing runs, gives up after `wait_seconds` (default 600) with a user notification, and is visible as `pending_change` in `anton_status`. The calling session names itself, so its own running turn does not block the change it asked for; its own background jobs do. `wait_seconds: 0` refuses instead of queueing, and `force: true` proceeds over running work and kills it, which the tool description reserves for an explicit user request.

The endpoint defaults to `http://127.0.0.1:3742`. `bridgeEndpointEnv` defaults to `ANTON_BRIDGE_ENDPOINT`, and a non-empty environment value overrides `bridgeEndpoint`. Registration fails loudly for a non-HTTP(S) endpoint. Each tool has its own timeout and propagates the caller's cancellation signal.

## Configuration

All fields are optional and default to the bundled Anton deployment:

```yaml
- id: tool-anton-lifecycle
  name: '@deepseek-ai/dsh-tool-anton-lifecycle'
  config:
    bridgeEndpoint: http://127.0.0.1:3742
    bridgeEndpointEnv: ANTON_BRIDGE_ENDPOINT
    statusToolEnabled: true
    startToolEnabled: true
    stopToolEnabled: true
    restartToolEnabled: true
```

Disable individual tools with the corresponding `*ToolEnabled: false` flag. Keep stop and restart disabled in deployments where the model must not control the supervisor.

## Export shape

This is a named function plugin exporting `name`, `inject`, `Config`, and `apply`; it intentionally has no default export. The package also owns an `./invariant` companion for package registration.

## Model Experience

### Tool schema

#### What the model sees

The four tool schemas and model-facing descriptions are generated in the [tool catalog](../../../docs/tool-catalog.md#deepseek-aidsh-tool-anton-lifecycle). `anton_status` and `anton_start` take no arguments; `anton_stop` and `anton_restart` take optional `force` and `wait_seconds`. All return the bridge's structured JSON payload.

#### Token effect

Each visible tool contributes a fixed, small schema cost to requests. Disabling unused lifecycle tools removes their schemas from the model-facing surface.

#### KV Cache effect

The schema prefix remains stable while endpoint and enablement policy are unchanged. Changing enabled tools or descriptions changes the visible tool prefix and may reduce cache reuse.

### Tool-call history and result

#### What the model sees

Successful status/start calls return the bridge's JSON result. Stop/restart answer `status: "waiting"` when running work holds them back, and otherwise may terminate the caller before a result can be rendered; refusal, timeout, or an unreachable bridge produces an explicit diagnostic rather than a false success.

#### Token effect

History grows with each tool call and the compact JSON response. Stop/restart normally add no completed result because the runtime process exits as requested.

#### KV Cache effect

Tool calls append after the stable request prefix. A restart creates a new runtime and therefore a new session/cache boundary.

## Known Limitations and Deferred Work

- The plugin requires the Anton Bridge to be running and reachable; it is not a general remote process manager.
- The bundled c0ntext engine still requires a compatible Docker/Compose runtime when the Anton Bridge is configured to start it. The lifecycle tools report that dependency's failure but do not install Docker or container images.
- Stop and restart are self-terminating operations. They cannot provide a normal post-action result to the process they terminate; use `anton_status` after the application is available again.

### Dev Note

- See the module JSDoc for the owning contract and its rationale.
