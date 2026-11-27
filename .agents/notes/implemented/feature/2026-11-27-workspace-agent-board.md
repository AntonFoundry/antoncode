# Agent Note: Workspace-scoped Agents board

Status: implemented

## Problem

The Agents overview mixes workspace previews, and a user must drill into one before seeing work from its Sessions. The user needs a live view scoped to the workspace they are already using.

## Decision

Agents opens into the workspace of the main Session instead of a cross-workspace overview. Root membership comes from the workspace registry; a child inherits its root's membership through Session lineage, not its working directory. Missing or cyclic lineage does not establish membership. An idle root stays visible when it owns active work. There is no separate workspace selection or persisted cross-workspace pin for this view.

## Consequences

The board reads the existing Session catalog and interaction status. An active catalog-only child may receive a status frame before its summary; the Client keeps a running hint until a stop, removal, authoritative list refresh, or summary supersedes it. The board does not open conversation streams, resume Agents, or poll individual Sessions. This keeps live monitoring independent of how many conversations the user has opened.

## Alternatives considered

**Keep an all-workspaces overview.** This preserves an independent navigation path, but the active workspace would not be the board’s consistent scope.

**Open a transcript stream per tile.** This provides more detail but retains Sessions and increases traffic for a status view.

## Verification

The assembled browser test holds two roots and a child in one workspace while another workspace runs independently. It checks visible activity, live starts and finishes, workspace switching without a reload, and narrow-window overflow. Component tests cover nested lineage, moved roots, unresolved parents, counts, and exact-child controls.
