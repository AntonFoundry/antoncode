# Agent Note: Durable provisional inbox admission

Status: proposed

## Problem

The [Agent loop](../../../../packages/core/agent-loop/src/agent.ts) claims queued input before asynchronous route selection, pre-step interception, and metadata preparation. A late authorization denial or crash can leave input neither pending nor admitted. Separate history writes can also leave a partially admitted batch. Reinserting the original messages cannot undo public claim effects already observed by consumers.

## Proposal

Keep original queue entries authoritative while a driver-owned provisional reservation identifies the input offered for one step. One durable disposition decides exactly which original entries leave the inbox and which complete messages enter history. A reservation does not grant dispatch authority.

### Prepare, commit, and recover

- **Prepare:** Record a required reservation with the proposal ID, turn and step, exact message IDs, and original queue partitions. Do not delete the input. Pass an immutable snapshot and proposal identity to selection and pre-step hooks. After asynchronous preparation, revalidate the reservation, queue and cancellation state, and exact effective route. Do not absorb new input into the reservation.
- **Commit:** Write one required disposition containing the proposal ID, the exact consumed or discarded IDs, and the complete admitted user/context batch, including transformed input. Support consume-only and selective discard as explicit outcomes. Inbox and history folds must derive from this same event; separate authoritative `user/message` appends would recreate the partial-write gap. Confirm the persistence-writer barrier before notifying claim consumers or handing off to the provider. Check authorization again at adapter handoff; a denial there must not requeue already admitted input.
- **Recover:** Replay a committed disposition once. Release an unresolved reservation before the restored Agent becomes available, leaving surviving entries in their original partitions and order. Preserve any durable cancellation or deletion; never resurrect discarded input. Park retained input without an implicit wake, provider call, or reconstructed protocol response. On ambiguous write or flush failure, reconcile from the durable log before another attempt or callback.

### Goal driver and ACP

The [goal-round driver](../../../../packages/goal/goal-round-driver/src/index.ts) requires its attempt to reach `claimed` before validating the goal revision and round in pre-step. Simply delaying the public claim notification breaks that check. Give the driver explicit provisional ownership of the matching proposal, distinct from admitted work. Keep the existing stale, competing-input, revision, activation, and round checks. Only committed admission may advance admitted-round accounting.

On stale goal rejection, select only the stale prompt and its associated round-zero context for discard by exact original IDs. Leave unrelated companions, including human and next-step input, in their original queues and order. Do not reconstruct companions from transformed hook output or enqueue synthetic context created during preparation.

[ACP](../../../../packages/acp/acp/src/session.ts) currently associates a prompt with a turn on the claim notification. Give the exact submitted prompt an explicit proposal outcome. Committed admission binds it to the turn; retained denial, cancellation, or intentional discard settles the live request without waiting for an unrelated turn end or implying admission. A later explicit retry of retained input must not resurrect the settled ACP request. Recovery must not fabricate a response for a disconnected request.

### Session and SDK compatibility

Both new event types are required-on-read, never ignorable. Test the actual released V4 reader before selecting a same-version addition: it must refuse the new records before any rewrite or recovery truncation, including when a damaged record precedes one. Otherwise use an adjacent format generation under the [released Session migration policy](../../implemented/architecture/2026-08-31-released-session-format-migrations.md). Preserve historical fixtures, acknowledge the persistence-type changes, and version or refold affected checkpoints.

Audit both [SDKs](../../../../packages/sdk/README.md), ACP, and other claim and `user/message` consumers. Preserve public history and stream behavior by deriving committed input exactly once from the disposition; provisional input is not model history. Document and fixture any protocol change. Keep late request enforcement disabled until these contracts hold.

## Alternatives considered

- **Compensating prepend:** deletion, history admission, and reinsertion are separate durable operations. A crash can lose or duplicate input, and reinsertion cannot retract claim notifications.
- **Peek without reservation:** simpler only if every consumer can use a non-owning snapshot and the loop can validate the same batch at disposition. The goal driver currently needs an explicit pre-step ownership transition.
- **Commit marker after ordinary history writes:** readers can observe an incomplete batch unless provisional rows are hidden and recovered transactionally. A marker alone is insufficient.

## Acceptance criteria

- Test raw and compressed persistence with crashes before and after disposition, failed or ambiguous flush, and repeated reopen. Retained input remains pending in order; committed input is admitted once; recovery never dispatches automatically.
- Cover mixed partitions, concurrent inserts and cancellation, transformed or dropped input, stale goal rejection with unrelated companions, and one terminal ACP outcome for each live request.
- Verify late metadata denial retains pending input and post-commit denial does not requeue it. Verify both SDKs, historical readers, and keyless recorded sessions before enabling request-time enforcement.

## Risks

A required Session transition affects persistence, projections, and every consumer of admitted input. Writer barriers can add latency. Hooks that mutate queues during preparation need explicit compatibility decisions. This proposal does not change runtime behavior.
