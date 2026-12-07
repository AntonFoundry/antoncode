# Agent Note: `/btw` sidecar questions

Status: implemented

## Problem

A user needs a side answer without adding a turn, settlement notice, or unrelated material to the primary conversation.

## Decision

`/btw <question>` starts a managed caller-delivered continuable subagent and returns local command-result metadata that the initiating Web client opens in the existing right Sidebar subagent chat. The command does not await child settlement. A related question uses the fork provider and the completed-turn prefix; an unrelated question uses the spawn provider and starts fresh.

Routes are preflighted in administrator order. Unavailable routes are skipped, then the configured policy either inherits the parent route or returns an actionable error. The optional `contextRelation` service classifies a question when mounted; otherwise `/btw` uses recent user-message subject-term overlap and chooses spawn when no overlap exists.

## Alternatives considered

**Answer in the primary conversation.** The extra prompt and response would enter the parent Session’s model context.

**Always start a fresh child.** Related questions would lose the completed context they need to answer.

## Consequences

The child settles outside the parent model context and remains available through the existing continuable-subagent controls. Command metadata is local dispatch data and is not a Session event or model-visible input.

## Testing

Focused command, command-result, client-listener, and Loader-composition tests cover the lifecycle, route fallback, metadata, and sidebar opening behavior.
