# Agent Note: Keep Chat mounted across window layout changes

Status: implemented

## Problem

The React split tree also determines the parent of each pane body. Opening or closing an adjacent buffer can change that parent and rebuild an already-loaded Conversation. Divider movement publishes and serializes the whole window tree at frame cadence.

## Decision

A visible Chat leaf owns its portal target by leaf id. The frame attaches the same target to the current pane body after each structural commit. Closing the pane or selecting a different tab in its pane group releases that view. Ordinary dividers preview their weights in the affected split and commit once when the pointer releases. Sidebar and Context dividers continue to publish their pixel widths through the column layout store.

## Alternatives considered

**Memoize the pane inside the split tree.** Memoization skips updates to stable React positions. A move to a different parent still unmounts that subtree.

**Persist each preview after a debounce.** A debounce reduces storage writes while leaving every preview to notify the shared layout subscribers.

## Consequences

A new Chat pane still mounts its own view. Moving a surviving pane preserves its Conversation state. The [window layout diagnostic](../../../../apps/web/tests/window-layout.perf.ts) exercises pane changes and divider movement with a seeded transcript.

In five WebKit 26.5 cycles on macOS, median Context open time was 257 ms before and 155 ms after, close was 243 ms before and 147 ms after, and splitting Chat below was 463 ms before and 343 ms after. The baseline divider was raised above the composer to allow the same pointer input in both runs. Eight pointer moves and release produced nine layout writes before and one after, with median worst frame intervals of 127 ms and 103 ms.
