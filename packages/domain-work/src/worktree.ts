// SPDX-License-Identifier: Apache-2.0
// Run worktree paths, branch naming, exclude entries and cleanup planning.

import { appError, err, ok, slugify, type AppError, type Result } from '@ambrosio/kernel';

/** Default chosen: maximum slug segment length when branch naming leaves length unspecified. */
export const MAX_BRANCH_SLUG_LENGTH = 48 as const;

/** Paths kept out of commits via .git/info/exclude for each run. */
export const RUN_EXCLUDE_ENTRIES = ['.ambrosio/', '.cursor/hooks.json'] as const;

export type WorktreeCleanupPlan = {
  readonly items: readonly string[];
  readonly requiresConfirmation: true;
};

const PATH_TRAVERSAL_PATTERN = /(?:^|[/\\])\.\.(?:[/\\]|$)|[/\\]|\.\./;

function containsPathTraversal(segment: string): boolean {
  return PATH_TRAVERSAL_PATTERN.test(segment) || segment.includes('\0');
}

function isNonEmptySegment(value: string): boolean {
  return value.trim().length > 0;
}

/** Returns the sibling worktree directory for a run checkout. */
export function runWorktreePath(
  codeRoot: string,
  repoName: string,
  runId: string,
): Result<string, AppError> {
  if (!isNonEmptySegment(codeRoot)) {
    return err(appError('validation_failed', 'code root is required'));
  }
  if (!isNonEmptySegment(repoName) || containsPathTraversal(repoName)) {
    return err(appError('validation_failed', 'invalid repository name'));
  }
  if (!isNonEmptySegment(runId) || containsPathTraversal(runId)) {
    return err(appError('validation_failed', 'invalid run id'));
  }
  const trimmedRoot = codeRoot.replace(/[/\\]+$/, '');
  return ok(`${trimmedRoot}/${repoName}-${runId}`);
}

/** Builds a lower-case branch name from the ticket key and a title slug. */
export function runBranchName(ticketKey: string, title: string): string {
  const key = ticketKey.trim();
  const rawSlug = slugify(title);
  const slug =
    rawSlug.length > MAX_BRANCH_SLUG_LENGTH ? rawSlug.slice(0, MAX_BRANCH_SLUG_LENGTH) : rawSlug;
  const branch = slug.length > 0 ? `${key}-${slug}` : key;
  return branch.toLowerCase();
}

function normaliseStagedPath(path: string): string {
  return path.replace(/\\/g, '/').replace(/^\.\/+/, '');
}

function matchesExcludeEntry(stagedPath: string, entry: string): boolean {
  const normalised = normaliseStagedPath(stagedPath);
  if (entry.endsWith('/')) {
    return normalised === entry.slice(0, -1) || normalised.startsWith(entry);
  }
  return normalised === entry || normalised.endsWith(`/${entry}`);
}

/** Returns staged paths that must never be pushed (run metadata and hook overrides). */
export function findStagedRunFiles(stagedPaths: readonly string[]): readonly string[] {
  const matches: string[] = [];
  for (const stagedPath of stagedPaths) {
    for (const entry of RUN_EXCLUDE_ENTRIES) {
      if (matchesExcludeEntry(stagedPath, entry)) {
        matches.push(stagedPath);
        break;
      }
    }
  }
  return matches;
}

/** Fails the pre-push check when staged run files are present. */
export function validateStagedPathsForPush(stagedPaths: readonly string[]): Result<void, AppError> {
  const blocked = findStagedRunFiles(stagedPaths);
  if (blocked.length > 0) {
    return err(appError('precondition_failed', 'staged run files must not be pushed'));
  }
  return ok(undefined);
}

const CLEANUP_ALLOWED_STATES = new Set(['done', 'abandoned']);

/** Lists worktree and branch removal after merge or abandonment; always requires confirmation. */
export function planWorktreeCleanup(
  worktree: { readonly path: string; readonly branch: string },
  workItemState: string,
): Result<WorktreeCleanupPlan, AppError> {
  if (!CLEANUP_ALLOWED_STATES.has(workItemState)) {
    return err(
      appError(
        'precondition_failed',
        'worktree cleanup is allowed only after merge or abandonment',
      ),
    );
  }
  if (worktree.path.trim().length === 0 || worktree.branch.trim().length === 0) {
    return err(appError('validation_failed', 'worktree path and branch are required'));
  }
  return ok({
    items: [worktree.path, worktree.branch],
    requiresConfirmation: true,
  });
}
