// SPDX-License-Identifier: Apache-2.0
// Run worktrees: create with a branch lock, preview and confirm cleanup, and guard pushes.

import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import {
  DEFAULT_REPOSITORY_BASE_BRANCH,
  RUN_EXCLUDE_ENTRIES,
  acquireBranchLock,
  planWorktreeCleanup,
  runBranchName,
  runWorktreePath,
  validateStagedPathsForPush,
  type WorktreeCleanupPlan,
} from '@ambrosio/domain-work';
import { appError, canonicalJson, err, ok, sha256Hex, type Result } from '@ambrosio/kernel';

import { runAtomic } from './atomic';
import type { RunPorts, StoredRun } from './ports/runs';

export type WorktreeCleanupPreview = WorktreeCleanupPlan & { readonly planHash: string };

function repoName(repo: string): string {
  const slash = repo.lastIndexOf('/');
  return slash === -1 ? repo : repo.slice(slash + 1);
}

export class WorktreeService {
  private readonly clock: AppDeps['clock'];
  private readonly uow: AppDeps['uow'];
  private readonly ports: Pick<RunPorts, 'worktrees' | 'locks' | 'runs'>;

  constructor(deps: AppDeps, ports: Pick<RunPorts, 'worktrees' | 'locks' | 'runs'>) {
    this.clock = deps.clock;
    this.uow = deps.uow;
    this.ports = ports;
  }

  /** Locks the branch, creates the worktree and writes excludes and hooks into it. */
  async create(
    ctx: UseCaseContext,
    run: StoredRun,
  ): Promise<Result<{ path: string; branch: string }>> {
    if (run.repo === null) {
      return err(appError('validation_failed', 'a run needs a repository to get a worktree'));
    }
    const name = repoName(run.repo);
    const path = runWorktreePath(run.codeRoot, name, run.id);
    if (!path.ok) {
      return path;
    }
    const branch = runBranchName(run.ticketKey, run.title);
    const locked = await this.lock(ctx, branch, run.id, run);
    if (!locked.ok) {
      return locked;
    }
    const created = await this.ports.worktrees.create({
      repoPath: `${run.codeRoot.replace(/[/\\]+$/, '')}/${name}`,
      path: path.value,
      branch,
      base: DEFAULT_REPOSITORY_BASE_BRANCH,
    });
    if (!created.ok) {
      await this.release(branch, run.id);
      return created;
    }
    const excluded = await this.ports.worktrees.addExcludes({
      path: path.value,
      entries: RUN_EXCLUDE_ENTRIES,
    });
    if (!excluded.ok) {
      return excluded;
    }
    const hooks = await this.ports.worktrees.writeHooks({ path: path.value });
    if (!hooks.ok) {
      return hooks;
    }
    return ok({ path: path.value, branch });
  }

  async lock(
    ctx: UseCaseContext,
    branch: string,
    runId: string,
    known?: StoredRun,
  ): Promise<Result<void>> {
    return runAtomic(this.uow, async (tx) => {
      let run: StoredRun | null = known ?? null;
      if (run === null) {
        const loaded = await this.ports.runs.get(tx, runId);
        if (!loaded.ok) {
          return loaded;
        }
        run = loaded.value;
      }
      if (run === null || run.workspaceId !== ctx.workspaceId) {
        return err(appError('not_found', 'run not found'));
      }
      const holder = await this.ports.locks.holder(tx, branch);
      if (!holder.ok) {
        return holder;
      }
      const request = {
        repo: run.repo ?? '',
        branch,
        runId,
        acquiredAt: this.clock.now(),
      };
      const acquired = acquireBranchLock(holder.value === null ? [] : [holder.value], request);
      if (!acquired.ok) {
        return acquired;
      }
      if (holder.value !== null) {
        return ok(undefined);
      }
      return this.ports.locks.acquire(tx, request);
    });
  }

  async previewCleanup(
    ctx: UseCaseContext,
    runId: string,
  ): Promise<Result<WorktreeCleanupPreview>> {
    const planned = await this.cleanupPlan(ctx, runId);
    if (!planned.ok) {
      return planned;
    }
    return ok({ ...planned.value, planHash: sha256Hex(canonicalJson(planned.value)) });
  }

  async clean(
    ctx: UseCaseContext,
    runId: string,
    input: { confirmPlanHash: string },
  ): Promise<Result<void>> {
    const planned = await this.cleanupPlan(ctx, runId);
    if (!planned.ok) {
      return planned;
    }
    if (sha256Hex(canonicalJson(planned.value)) !== input.confirmPlanHash) {
      return err(
        appError('precondition_failed', 'the cleanup plan changed since it was previewed'),
      );
    }
    const run = await this.load(ctx, runId);
    if (!run.ok) {
      return run;
    }
    const { worktreePath, branch } = run.value;
    if (worktreePath === null || branch === null) {
      return err(appError('precondition_failed', 'the run has no worktree to clean'));
    }
    const removed = await this.ports.worktrees.remove({ path: worktreePath, branch });
    if (!removed.ok) {
      return removed;
    }
    return this.release(branch, runId);
  }

  async prePushCheck(ctx: UseCaseContext, runId: string): Promise<Result<void>> {
    const run = await this.load(ctx, runId);
    if (!run.ok) {
      return run;
    }
    if (run.value.worktreePath === null) {
      return err(appError('precondition_failed', 'the run has no worktree'));
    }
    const staged = await this.ports.worktrees.stagedPaths({ path: run.value.worktreePath });
    if (!staged.ok) {
      return staged;
    }
    const checked = validateStagedPathsForPush(staged.value);
    if (!checked.ok) {
      return err(appError('validation_failed', checked.error.message));
    }
    return ok(undefined);
  }

  private async cleanupPlan(
    ctx: UseCaseContext,
    runId: string,
  ): Promise<Result<WorktreeCleanupPlan>> {
    const run = await this.load(ctx, runId);
    if (!run.ok) {
      return run;
    }
    const { worktreePath, branch, repo } = run.value;
    if (worktreePath === null || branch === null || repo === null) {
      return err(appError('precondition_failed', 'the run has no worktree to clean'));
    }
    let state = run.value.status === 'cancelled' ? 'abandoned' : 'running';
    if (state !== 'abandoned') {
      const merged = await this.ports.worktrees.branchMerged({
        repoPath: `${run.value.codeRoot.replace(/[/\\]+$/, '')}/${repoName(repo)}`,
        branch,
      });
      if (!merged.ok) {
        return merged;
      }
      state = merged.value ? 'done' : 'running';
    }
    return planWorktreeCleanup({ path: worktreePath, branch }, state);
  }

  private async load(ctx: UseCaseContext, runId: string): Promise<Result<StoredRun>> {
    const loaded = await this.uow.read((tx) => this.ports.runs.get(tx, runId));
    if (!loaded.ok) {
      return loaded;
    }
    if (loaded.value === null || loaded.value.workspaceId !== ctx.workspaceId) {
      return err(appError('not_found', 'run not found'));
    }
    return ok(loaded.value);
  }

  private release(branch: string, runId: string): Promise<Result<void>> {
    return runAtomic(this.uow, (tx) => this.ports.locks.release(tx, branch, runId));
  }
}
