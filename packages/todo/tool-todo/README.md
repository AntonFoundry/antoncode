---
description: "The model-facing todo_write tool over the DeepSeek Harness session log: whole-tree replacement, per-session ownership, and the todos projection, for users and maintainers choosing, configuring, or debugging the tool."
kind: "package-reference"
---

# @deepseek-ai/dsh-tool-todo

English

## Summary

`dsh-tool-todo` gives the agent a structured task tree to plan with: break multi-step work into concrete tasks nested up to three levels, mark the active task, and check tasks off as they finish. The list survives across turns and reopened sessions, so the agent and the UI always see the latest plan. One configuration flag decides whether several tasks may be in progress at once, for agents that run work in parallel. Use it wherever an agent should keep a visible task list; each update replaces the whole tree, and only the owning agent session can change it.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Use this package when you want the agent to maintain a visible task list while it works: plan multi-step work, show what is active, and record completion. Mounting it with the parallelism flag is the only setup; the agent then updates the list through its own planning tool whenever the plan changes.

### When to choose it

Choose it when one agent session should own the task list and whole-list updates are fine — the common shape for planning tools. Avoid it when several agents must share one list or when you need per-item edits: the list belongs to one agent and every update replaces the whole list. It needs an agent session to exist at all; automation-only surfaces that never run an agent cannot use it.

### Minimal configuration

`allowParallelInProgress` is required with no default: a composition that omits it fails at load, and a non-boolean value is rejected. Set `true` for agents that may run work concurrently (subagents, background commands, workflow fan-out) and `false` for the single-active discipline.

```yaml
- name: '@deepseek-ai/dsh-tool-todo'
  config:
    allowParallelInProgress: true
```

| Field | Default | Meaning |
|---|---|---|
| `allowParallelInProgress` | required | Whether several todos may be `in_progress` at once; also selects the active-status clause of the model description |

The generated [configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-tool-todo) is the exhaustive source for the accepted field.

### What each call does

The agent sends the ENTIRE tree on every update; the new tree replaces the previous one, so there are no partial updates or per-node edits. Ordinary updates must retain all existing nodes at their original positions and may append tasks at any existing level, change statuses and priorities, or add children within the depth limit. Removing, renaming, moving, reordering, or clearing tasks requires `replace_existing: true`, which the agent is instructed to use only at the user's explicit request; the tool cannot verify that intent. Each node is a short task description, a status of `pending`, `in_progress`, `completed`, or `cancelled`, an optional `priority` of `high`, `medium`, or `low`, and optional `children` — up to three levels (task, child, grandchild). A successful update returns the new counts over the whole tree — `Updated todo tree: <pending> pending, <inProgress> in progress, <completed> completed, <cancelled> cancelled.` — and the UI shows the new plan. Corrupted entries are repaired before validation: object keys are trimmed, a bare string becomes a `pending` node, entries without usable content are dropped, an unknown status becomes `pending`, an unknown priority is omitted, and nesting below the third level is ignored. Updates fail visibly when a task description is duplicated anywhere in the tree, when a non-empty tree has no salvageable entry, or — when parallel work is disabled — when more than one node in the tree is marked in progress.

Historical flat `todo/write` records retain their released per-turn lifetime: the next `turn/start` clears them, and they do not become a standing prompt. Current tool calls write required `todo/tree-write` records instead; older readers that do not know this event refuse the Session before replay rather than dropping subtasks or misreading cancellation.

The latest tree persists across turns and is the standing plan: the `todo:standing-plan` system-prompt section renders it as a checklist on every model request, with content kept literal (including `{{…}}` groups), so a request to continue extends the real plan. Continuation instructions follow the checklist as a separate paragraph.

### Single owner

The task list belongs to the one agent session that created it — subagents and other agents each keep their own list, and there is no way to share a list between agents. A call from outside an agent session is rejected, so the agent learns the update failed instead of silently writing nowhere. If you need a list shared across agents, this package does not provide it.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

This section explains the design decisions behind the tool and points at the code that realizes them; the observable behavior is fully covered in [Use this package](#use-this-package).

### Design philosophy

The tool is built on four commitments:

- **Whole-tree replace, log-backed state.** The model resends the entire tree; the `todo/tree-write` snapshot lives on the event-sourced session log, so durability, replay, and resume reconstruction come from the log rather than a service.
- **Single owner.** The list belongs to the calling agent session; there is no shared or swarm scope, and non-agent callers are rejected.
- **Deployment policy, not a coded rule.** `allowParallelInProgress` is a required composition choice because the tool cannot observe runtime concurrency.
- **Repair, then validate.** A tolerant schema lets corrupted entries reach `execute`, which salvages them and then rejects duplicate content or excess active nodes, so one malformed node does not lose the whole call and the logged snapshot is the canonical tree the result echoes.

The [todo_write tool Agent Note](../../../.agents/notes/archived/feature/2026-06-29-todo-write-tool.md) records the original design and alternatives; the [parallel in-progress Agent Note](../../../.agents/notes/archived/feature/2026-07-26-todo-parallel-in-progress.md) records the policy decision.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Plugin entry: `Config` schema, tool registration, `todos` projection unit |
| [`src/types.ts`](src/types.ts) | The one home of the `todos` projection-key declaration and its payload types |
| [`src/client.ts`](src/client.ts) | Client-namespace re-export of the types outlet |

### Export shape

The plugin is a function/namespace plugin: it exports `name` / `inject` / `apply` and no default export. A stray `export default` would make the Loader's `unwrapExports` collapse the module and drop `inject` (see [postmortem 0001](../../../docs/postmortem/0001-acp-default-export-drops-inject.md)).

### Session projection

When the composition mounts `ctx.sessionProjections` ([`@deepseek-ai/dsh-session-projection`](../../session/session-projection/README.md)), this package registers the `todos` unit: the projection is the standing plan — the latest whole `todo/tree-write` tree, `null` before the first write, kept across turns until the next write replaces it (`stateVersion` 5). The `todo:standing-plan` prompt section reads the same projection state. The key merges into `SessionProjectionMap` here; carriers serve the value on the history tail page and the `session/projection` push frame. See [src/index.ts](src/index.ts) for the unit registration.

### Call mechanics

Each call validates the submitted list against the schema, rejects incoherent input, and on success appends the full snapshot as a `todo/tree-write` session event and returns the new counts; the current list is always the most recent `todo/tree-write` in the log (last-write-wins on replay). See [src/index.ts](src/index.ts) for the exact validation and append steps.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

Read these pages when the package-level contract is not enough. They move from the session subsystem to the generated catalogs and the decision records behind the tool.

- [Todo subsystem](../../../docs/subsystems/todo.md) — the `todo/tree-write` event payload, ownership rules, and `TodoItem`.
- [todo group map](../README.md) — the sibling group page and its package table.
- [Generated tool catalog](../../../docs/tool-catalog.md#deepseek-aidsh-tool-todo) — the `todo_write` schema the model receives.
- [Generated configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-tool-todo) — every accepted config field and its source declaration.
- [todo_write tool Agent Note](../../../.agents/notes/archived/feature/2026-06-29-todo-write-tool.md) — the original design, alternatives, and dropped fields.
- [parallel in-progress Agent Note](../../../.agents/notes/archived/feature/2026-07-26-todo-parallel-in-progress.md) — why the active-count cap is a deployment policy.

-----

<a id="model-experience"></a>
## Model Experience

### Tool schema

#### What the model sees

The model sees the generated [`todo_write` schema](../../../docs/tool-catalog.md#deepseek-aidsh-tool-todo): an object with optional `replace_existing` and a required `todos` array of nodes `{ content, status, priority?, children? }` nested up to three levels, where `status` is `pending`, `in_progress`, `completed`, or `cancelled`; each level also accepts a bare string. The tool description carries the plan-first workflow (record non-trivial plans with `plan_write` first), persistence, delegation, and node-lifecycle rules; its parallelism clause follows `allowParallelInProgress`.

#### Token effect

Fixed schema cost on every request where the tool is visible; the description and schema are stable for a given configuration.

#### KV Cache effect

Prefix-stable while the definition and visibility are unchanged. Plugin lifecycle or scoped restrictions may invalidate reuse from this schema.

### Tool-call history and result

#### What the model sees

Each assistant tool call retains the entire replacement tree in its arguments. Success returns exactly `Updated todo tree: <pending> pending, <inProgress> in progress, <completed> completed, <cancelled> cancelled.` Stable failures are `Error: invalid todos: duplicate content "<content>"`, `Error: invalid todos: no salvageable entries — every node was malformed`, `Error: todo_write requires an owning agent session`, and — only where the deployment set `allowParallelInProgress: false` — `Error: invalid todos: at most one task may be in_progress across the whole tree (got <n>)`. A write that would lose or reposition an existing task fails with `todo_write would remove, rename, move, or reorder existing task ...`; retry with the complete standing tree, or set `replace_existing` for an explicitly requested restructuring. The latest tree also reaches every request through the `todo:standing-plan` system-prompt section.

#### Token effect

Token growth scales with every full list the model submits, and those call arguments remain until compaction. The result itself is small and fixed-shape.

#### KV Cache effect

Append-only; newly visible content follows the reusable request prefix and does not invalidate existing KV-cache entries.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>


These limits define when the tool is a poor fit. They are current package constraints, not a task backlog.

- **Single-owner scope only** — the list belongs to the one calling agent session; subagent, shared, and swarm scopes are a deliberate cut, and a non-agent caller is rejected.
- **Nodes have no separate identifier** — preservation matches globally unique task content, so renaming requires an explicit replacement.
- **Whole-tree replacement is the only operation** — no partial updates, no read-back tool, and no per-node edits; the model must resend the entire tree each call.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

This Dev Note is working context for maintainers: open questions and directions that are not decided. It is explicitly non-authoritative — shipped behavior, limits, and accepted rationale live in the sections above, the package code, and the linked Agent Notes.

#### Future: cross-agent and shared lists

The single-owner scope is a deliberate cut, and cross-agent or shared lists remain a separate future design: they would need per-item log deltas and explicit scope selection, and would change the model-visible contract. No design exists yet.

</details>
