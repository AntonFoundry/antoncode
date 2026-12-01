/**
 * Pure worktree-name and repository-resolution helpers shared by the composer
 * context bar and the session header's repo-status chip.
 *
 * @module dsh-client-ui-worktree/helpers
 */

import type { WorktreeModePrefView } from '@deepseek-ai/dsh-api-workspace-controller/worktree-types'
import type { WorkspaceSnapshot } from '@deepseek-ai/dsh-api-workspace-controller/client'
import { workspaceRepositoryPath } from '@deepseek-ai/dsh-util-workspace-path'

/**
 * Select the worktree directory basename used to prefix Session labels.
 * @param path - Slash-delimited directory path; trailing separators are ignored.
 * @returns Last nonempty path segment, or the original path when no segment exists.
 */
export function worktreeName(path: string): string {
  return path.split('/').filter(Boolean).at(-1) ?? path
}

/**
 * The governing repository preference for a checkout or registered worktree directory.
 * @param path - Working directory; separators normalize for matching, case is preserved.
 * @param prefs - Recorded repository paths and their new-session preferences.
 * @param byRepo - Registered worktrees grouped by repository.
 * @returns The owning repository and its optional stored preference, or undefined when no root matches.
 */
export function resolveRepo(
  path: string,
  prefs: WorkspaceSnapshot['worktrees']['prefs'],
  byRepo: WorkspaceSnapshot['worktrees']['byRepo'],
): { key: string; pref: WorktreeModePrefView | undefined } | undefined {
  const key = workspaceRepositoryPath(path, [...Object.keys(prefs), ...Object.keys(byRepo)], Object.values(byRepo).flat())
  return key === undefined ? undefined : { key, pref: prefs[key] }
}
