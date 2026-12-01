---
kind: upgrade-guide
description: "GUI sessions without a repository preference now share the selected checkout, and explicit new worktrees use managed storage."
---

# Managed worktrees and new-session defaults

## Change

GUI New Session previously created a Git worktree when a repository had no saved mode preference. It now uses the selected Workspace without creating another directory. These Sessions share files; they are not isolated.

The Web bundle configures the `worktree` row with `storageRoot: !!js dshHomePath('worktrees')`. Newly requested worktrees live under `<storageRoot>/<sha256-of-canonical-repository-path>/<slug>` instead of beside the repository. Existing worktree records, paths, Workspace ids, Sessions, and saved preferences remain unchanged. Explicit new-worktree creation failures stop Session creation rather than falling back to shared files.

## Migration

1. To keep separate files for future GUI Sessions, open the composer location selector and choose **New worktree (next session)**. Existing saved `new` and `reuse` preferences remain effective. Choose **Current checkout (next session)** to share the selected Workspace.
2. If external scripts assume sibling worktree paths, read the returned record's `path` instead. Custom deployments can set the `worktree` row's `config.storageRoot` to an absolute directory; omitting that field retains the service's sibling layout governed by `parentSuffix`.
3. Start a Session and check its location. Explicit new worktrees must appear under the configured managed root; ordinary Sessions must stay in the selected Workspace. Do not move or delete existing directories to adopt this change.
