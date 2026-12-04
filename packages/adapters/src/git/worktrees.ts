// SPDX-License-Identifier: Apache-2.0
// Sibling run worktrees. Run bundles, hooks and context live outside the worktree, so cleanliness
// is judged from `git status --ignored` rather than from files this adapter places inside it.

import { access, realpath } from 'node:fs/promises';
import path from 'node:path';

import type { WorktreePort } from '@ambrosio/app-work';
import { appError, err, ok, type Result } from '@ambrosio/kernel';

import { Git, type GitOptions } from './git.js';
import { runHardenedGit, type HardenedGitInput } from './hardened-git-runner.js';

export const RUN_FILE_SEGMENTS: readonly string[] = ['.ambrosio', 'harness-mount'];
export const AGENT_CONFIG_SEGMENTS: readonly string[] = [
  '.cursor',
  '.claude',
  '.codex',
  '.gemini',
  '.opencode',
];
export const AGENT_POLICY_FILES: readonly string[] = ['CLAUDE.md', 'AGENTS.md', 'GEMINI.md'];

export type PorcelainEntry = {
  readonly path: string;
  readonly status: string;
};

export type PorcelainReport = {
  readonly entries: readonly PorcelainEntry[];
  readonly polluting: readonly string[];
};

function isUntrackedOrIgnored(status: string): boolean {
  return status === '??' || status === '!!';
}

/** True when a status entry is run or agent state that must never sit in a worktree. */
export function isPollutingEntry(entry: PorcelainEntry): boolean {
  const trimmed = entry.path.replace(/\/+$/, '');
  const segments = trimmed.split('/');
  const first = segments[0] ?? '';
  if (RUN_FILE_SEGMENTS.includes(first)) {
    return true;
  }
  if (!isUntrackedOrIgnored(entry.status)) {
    return false;
  }
  if (AGENT_CONFIG_SEGMENTS.includes(first)) {
    return true;
  }
  return entry.status === '??' && AGENT_POLICY_FILES.includes(segments[segments.length - 1] ?? '');
}

/** Parses `status --porcelain=v1 -z` output, including the extra path of renames and copies. */
export function parsePorcelainV1(output: string): readonly PorcelainEntry[] {
  const tokens = output.split('\0');
  const entries: PorcelainEntry[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index] ?? '';
    if (token.length < 4) {
      continue;
    }
    const status = token.slice(0, 2);
    entries.push({ status, path: token.slice(3) });
    if (status.includes('R') || status.includes('C')) {
      index += 1;
    }
  }
  return entries;
}

type WorktreeLocation = {
  readonly toplevel: string;
  readonly gitDir: string;
  readonly commonDir: string;
};

export type GitWorktreesOptions = GitOptions & {
  readonly hardened?: Pick<HardenedGitInput, 'run' | 'runHome'>;
};

export class GitWorktrees implements WorktreePort {
  private readonly git: Git;
  private readonly hardened: Pick<HardenedGitInput, 'run' | 'runHome'>;

  constructor(options: GitWorktreesOptions = {}) {
    this.git = new Git(options);
    this.hardened = options.hardened ?? {};
  }

  async create(input: {
    readonly repoPath: string;
    readonly path: string;
    readonly branch: string;
    readonly base: string;
  }): Promise<Result<void>> {
    if (!path.isAbsolute(input.repoPath) || !path.isAbsolute(input.path)) {
      return err(appError('validation_failed', 'Repository and worktree paths must be absolute'));
    }
    const branch = await this.git.validateBranchName(input.repoPath, input.branch);
    if (!branch.ok) {
      return branch;
    }
    const base = await this.git.validateRevision(input.repoPath, input.base);
    if (!base.ok) {
      return base;
    }
    if (await exists(input.path)) {
      return err(appError('conflict', 'The worktree path is already taken'));
    }
    const branchRef = await this.git.execStatus(input.repoPath, [
      'rev-parse',
      '--verify',
      '--quiet',
      `refs/heads/${input.branch}`,
    ]);
    if (!branchRef.ok) {
      return branchRef;
    }
    if (branchRef.value.exitCode === 0) {
      return err(appError('conflict', 'The branch already exists'));
    }
    const added = await this.git.exec(input.repoPath, [
      'worktree',
      'add',
      '-b',
      input.branch,
      input.path,
      input.base,
    ]);
    return added.ok ? ok(undefined) : added;
  }

  /**
   * Run files, hooks and context are kept under the run directory, never inside the worktree, so
   * nothing is written here. The call only confirms that the path is a linked worktree.
   */
  async writeHooks(input: { readonly path: string }): Promise<Result<void>> {
    const location = await this.locate(input.path);
    if (!location.ok) {
      return location;
    }
    return location.value.gitDir === location.value.commonDir
      ? err(appError('precondition_failed', 'The path is the main checkout, not a run worktree'))
      : ok(undefined);
  }

  /**
   * Run files live outside the worktree; cleanliness is enforced by the ignored-status probe, not
   * by editing the repository's exclude file.
   */
  async addExcludes(input: {
    readonly path: string;
    readonly entries: readonly string[];
  }): Promise<Result<void>> {
    if (input.entries.length === 0) {
      return ok(undefined);
    }
    for (const entry of input.entries) {
      if (
        entry.trim() === '' ||
        entry.startsWith('#') ||
        entry.startsWith('!') ||
        /[\0\r\n]/.test(entry)
      ) {
        return err(appError('validation_failed', 'Exclude entry is invalid'));
      }
    }
    const location = await this.locate(input.path);
    if (!location.ok) {
      return location;
    }
    const { gitDir, commonDir } = location.value;
    if (gitDir === commonDir) {
      return err(
        appError('precondition_failed', 'The path is the main checkout, not a run worktree'),
      );
    }
    return ok(undefined);
  }

  async stagedPaths(input: { readonly path: string }): Promise<Result<readonly string[]>> {
    const out = await runHardenedGit({
      ...this.hardened,
      cwd: input.path,
      args: ['diff', '--cached', '--name-only', '-z'],
    });
    if (!out.ok) {
      return out;
    }
    if (out.value.exitCode !== 0) {
      return err(
        appError('external_failed', 'Could not list staged paths', {
          exitCode: out.value.exitCode,
          stderrExcerpt: out.value.stderr,
        }),
      );
    }
    return ok(out.value.stdout.split('\0').filter((entry) => entry.length > 0));
  }

  /** Removes the worktree and deletes its branch; refuses the main checkout. */
  async remove(input: { readonly path: string; readonly branch: string }): Promise<Result<void>> {
    const location = await this.locate(input.path);
    if (!location.ok) {
      return location;
    }
    const { gitDir, commonDir, toplevel } = location.value;
    if (gitDir === commonDir) {
      return err(
        appError('precondition_failed', 'The path is the main checkout, not a run worktree'),
      );
    }
    const mainRoot = path.basename(commonDir) === '.git' ? path.dirname(commonDir) : commonDir;
    const branch = await this.git.validateBranchName(mainRoot, input.branch);
    if (!branch.ok) {
      return branch;
    }
    const head = await runHardenedGit({
      ...this.hardened,
      cwd: toplevel,
      args: ['symbolic-ref', '--quiet', 'HEAD'],
    });
    if (!head.ok) {
      return head;
    }
    if (head.value.exitCode !== 0 || head.value.stdout.trim() !== `refs/heads/${input.branch}`) {
      return err(
        appError('precondition_failed', 'The worktree is not checked out on the given branch'),
      );
    }
    const removed = await this.git.exec(mainRoot, ['worktree', 'remove', '--force', toplevel]);
    if (!removed.ok) {
      return removed;
    }
    const deleted = await this.git.exec(mainRoot, ['branch', '-D', input.branch]);
    return deleted.ok ? ok(undefined) : deleted;
  }

  /** The configured commit email inside the worktree, or null when none is set. */
  async configuredEmail(input: { readonly path: string }): Promise<Result<string | null>> {
    const out = await runHardenedGit({
      ...this.hardened,
      cwd: input.path,
      args: ['config', '--get', 'user.email'],
    });
    if (!out.ok) {
      return out;
    }
    if (out.value.exitCode === 1) {
      return ok(null);
    }
    if (out.value.exitCode !== 0) {
      return err(
        appError('external_failed', 'Could not read the configured email', {
          exitCode: out.value.exitCode,
          stderrExcerpt: out.value.stderr,
        }),
      );
    }
    const email = out.value.stdout.trim();
    return ok(email === '' ? null : email);
  }

  /** True when every commit on the branch is reachable from the repository's current HEAD. */
  async branchMerged(input: {
    readonly repoPath: string;
    readonly branch: string;
  }): Promise<Result<boolean>> {
    const branch = await this.git.validateBranchName(input.repoPath, input.branch);
    if (!branch.ok) {
      return branch;
    }
    const counted = await this.git.exec(input.repoPath, [
      'rev-list',
      '--count',
      `HEAD..refs/heads/${input.branch}`,
      '--',
    ]);
    if (!counted.ok) {
      return counted;
    }
    return ok(counted.value.stdout.trim() === '0');
  }

  /**
   * Status of the worktree including ignored entries. A failing probe is an error, never an empty
   * list, so a cage cannot mistake "could not look" for "clean".
   */
  async porcelainIgnored(worktreePath: string): Promise<Result<PorcelainReport>> {
    const out = await runHardenedGit({
      ...this.hardened,
      cwd: worktreePath,
      args: ['status', '--porcelain=v1', '--ignored=matching', '--untracked-files=all', '-z'],
    });
    if (!out.ok) {
      return out;
    }
    if (out.value.exitCode !== 0) {
      return err(
        appError('external_failed', 'Worktree status could not be read', {
          exitCode: out.value.exitCode,
          stderrExcerpt: out.value.stderr,
        }),
      );
    }
    const entries = parsePorcelainV1(out.value.stdout);
    return ok({
      entries,
      polluting: entries.filter(isPollutingEntry).map((entry) => entry.path),
    });
  }

  /** Status lines in the `XY path` form used by the federation cleanliness probe. */
  async porcelainIgnoredLines(worktreePath: string): Promise<Result<readonly string[]>> {
    const report = await this.porcelainIgnored(worktreePath);
    if (!report.ok) {
      return report;
    }
    return ok(report.value.entries.map((entry) => `${entry.status} ${entry.path}`));
  }

  private async locate(worktreePath: string): Promise<Result<WorktreeLocation>> {
    if (!path.isAbsolute(worktreePath)) {
      return err(appError('validation_failed', 'Worktree path must be absolute'));
    }
    let real: string;
    try {
      real = await realpath(worktreePath);
    } catch {
      return err(appError('precondition_failed', 'The path is not a git worktree'));
    }
    const out = await runHardenedGit({
      ...this.hardened,
      cwd: real,
      args: [
        'rev-parse',
        '--path-format=absolute',
        '--show-toplevel',
        '--git-dir',
        '--git-common-dir',
      ],
    });
    if (!out.ok) {
      return out;
    }
    const lines = out.value.stdout.split('\n').filter((line) => line.length > 0);
    const [toplevel, gitDir, commonDir] = lines;
    if (
      out.value.exitCode !== 0 ||
      toplevel === undefined ||
      gitDir === undefined ||
      commonDir === undefined ||
      (await realpath(toplevel)) !== real
    ) {
      return err(appError('precondition_failed', 'The path is not a git worktree'));
    }
    return ok({
      toplevel: real,
      gitDir: await realpath(gitDir),
      commonDir: await realpath(commonDir),
    });
  }
}

async function exists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}
