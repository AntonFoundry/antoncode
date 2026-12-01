# Agent Note: Managed worktree storage and explicit isolation

Status: implemented

## Problem

Creating a separate checkout for every GUI Session multiplies project-adjacent directories and Workspace groups even when the user only wants another conversation. Directory-name heuristics also confuse repository ownership once checkouts live in managed storage. Existing Sessions and external memory plugins retain path-based identities, so relocating old directories can detach history or memory.

## Decision

General GUI New Session uses the selected Workspace unless the repository has an explicit `new` or `reuse` preference. Sharing that Workspace means sharing files, not isolation. An explicit new-worktree failure stops creation and reports through the Workspace notice; it never silently opens the shared checkout.

The Web composition puts new worktrees under the Harness home's `worktrees` directory. `WorktreeRegistry.storageRoot` chooses an absolute managed root; a full SHA-256 of the canonical repository path separates repositories with identical names. Omission preserves the service's configurable sibling layout. Registered worktree paths identify their owning repository for both navigation and preference controls.

Existing records, Session directories, Workspace ids, and preferences are not migrated. The [Git worktree lifecycle decision](2026-10-08-worktree-per-session-isolation.md) remains active for registration, branch ownership, rollback, and removal; this decision supersedes its automatic-isolation default, checkout fallback, and shipped storage location.

## Alternatives considered

**Keep automatic worktree creation and hide its directories.** This leaves one checkout and Workspace per conversation, including conversations that do not need independent files.

**Switch branches inside one shared checkout.** A branch name cannot isolate concurrent file edits, shell commands, editors, or language servers.

**Relocate existing worktrees automatically.** Recorded Session paths and external memory identities require a separate explicit migration.

## Consequences

Ordinary Sessions create no checkout directories. Users needing concurrent independent edits must choose New worktree. Managed worktrees still use separate physical files and shared Git objects; this is not an APFS clone or mounted copy-on-write filesystem. External path-based memory identities remain separate.

Registry tests cover isolation, canonical managed paths, same-name repositories, and reopening legacy records under managed configuration. Client tests cover defaults, preference ownership, and creation refusal without shared-checkout fallback. The browser regression loads a recorded Session through the shipped Web composition, exercises both creation modes, and checks that the recorded history remains unchanged.
