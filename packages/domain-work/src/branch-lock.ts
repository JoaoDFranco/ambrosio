// SPDX-License-Identifier: Apache-2.0
// Branch locks: one active run per repository branch.

import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';

export type BranchLock = {
  readonly repo: string;
  readonly branch: string;
  readonly runId: string;
  readonly acquiredAt: Date;
};

export type BranchLockRequest = {
  readonly repo: string;
  readonly branch: string;
  readonly runId: string;
  readonly acquiredAt: Date;
};

function lockKey(repo: string, branch: string): string {
  return `${repo}\0${branch}`;
}

/** Acquires a branch lock, rejecting a different run on the same branch. */
export function acquireBranchLock(
  existing: readonly BranchLock[],
  request: BranchLockRequest,
): Result<readonly BranchLock[], AppError> {
  const key = lockKey(request.repo, request.branch);
  for (const lock of existing) {
    if (lockKey(lock.repo, lock.branch) !== key) {
      continue;
    }
    if (lock.runId === request.runId) {
      return ok(existing);
    }
    return err(appError('conflict', 'branch is locked by another run'));
  }
  const next: BranchLock = {
    repo: request.repo,
    branch: request.branch,
    runId: request.runId,
    acquiredAt: request.acquiredAt,
  };
  return ok([...existing, next]);
}

/** Releases a lock when the caller is the holding run. */
export function releaseBranchLock(
  existing: readonly BranchLock[],
  input: { readonly repo: string; readonly branch: string; readonly runId: string },
): Result<readonly BranchLock[], AppError> {
  const key = lockKey(input.repo, input.branch);
  const lock = existing.find((entry) => lockKey(entry.repo, entry.branch) === key);
  if (lock === undefined) {
    return ok(existing);
  }
  if (lock.runId !== input.runId) {
    return err(appError('forbidden', 'only the holding run may release the branch lock'));
  }
  return ok(existing.filter((entry) => lockKey(entry.repo, entry.branch) !== key));
}
