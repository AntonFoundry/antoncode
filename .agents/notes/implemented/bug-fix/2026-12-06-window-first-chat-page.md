# Agent Note: Window the first loaded Chat page

Status: implemented

## Problem

An ordinary Session open loads a tail page of at least 50 messages. A page can contain fewer than 33 turns while producing thousands of transcript elements. Workspace switches repeatedly pay to mount that page before the viewport has settled.

## Decision

Chat windows pages with more than twelve turns. Its initial render mounts four recent turns and the restored reading turn, if present. After the viewport is measured, the visible range determines which turns stay mounted. The latest turn, interactive turns, and the loaded history during Chat Find retain their existing behavior.

## Alternatives considered

**Keep the previous workspace Session alive.** A one-Session cache reused the loaded history, but the destination Chat still paid to mount its transcript. The workspace-switch test showed similar or worse ready times.

**Restore workspace layout during the selection event.** Combining the tree, registry and focus update into one write changed timing little in the workspace-switch test. The normal history page still dominated the mount.

## Consequences

The [workspace-switch diagnostic](../../../../apps/web/tests/workspace-switch.perf.ts) opens two 240-turn fixtures with different Context layouts and observes the ready transcript after each click. Windowing limits mounted turns while the full loaded history remains available to Chat Find. The latest turn mounts as a unit, so a single tool-heavy turn can still be expensive.

In WebKit 26.5 on macOS, seven repeat switches had a median ready time of 258 ms with the previous window and 146 ms with first-page windowing. The Chat scroll area held 2,872–2,917 elements before and 566–611 after. Restoring the previous window sizes also makes the diagnostic's first-page placeholder assertion fail.
