# Agent Note: Deleting a message truncates the Session log in place

Status: implemented

## Problem

Users need to delete a sent message and everything after it from the current conversation, leaving nothing of the removed tail for the model. Forking already continues in a new conversation without that tail, but it leaves the original unchanged. Session logs are append-only and model history is reconstructed from the log, so deletion must remove the events themselves rather than hide them.

## Decision

Deletion is a true tail cut of the durable log at the deleted message's turn boundary, through a new `SessionHandle.truncate(length)` persistence operation. It adds no event type and changes no Session format: kept lines keep their records and contiguous seqs. The JSONL backend rewrites the kept prefix to a synced temp file and renames it over the artifact, because compressed logs store multi-event Zstandard frames that cannot be cut at an arbitrary seq in place; a crash leaves the complete old or the complete shorter log.

`session/truncate` runs only while the Agent and its subagents are idle with no queued input. It disposes the live Agent, cuts the log under the write handle, and resumes the Session, so every in-memory projection is rebuilt from the kept prefix instead of being unfolded. Input that was queued in the kept prefix and delivered in the removed tail is cleared with ordinary inbox splices so the resumed Agent does not deliver it again; those splices are not model-visible.

## Alternatives considered

**Append a deletion event and filter it in folds.** Rejected: every model-visible fold would need to honor it, and the removed content would remain in the log.

**Truncate the live in-memory Session.** Rejected: projection folds are not reversible, and the Agent, inbox, and surfaces hold derived state from the removed events.

**Byte-truncate the artifact.** Rejected for the default compressed format: a seq boundary usually falls inside a frame, and re-appending a partial frame after truncation is not atomic.

## Consequences

The operation refuses a cut into a fork-inherited prefix or a cut that would remove a subagent child's catalog entry. Reopening after a cut reconstructs the Session from the retained events.
