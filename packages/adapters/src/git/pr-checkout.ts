// SPDX-License-Identifier: Apache-2.0
// Detached, read-only checkout of a colleague's pull request at the exact head SHA. Agent
// configuration from the pull request is never kept: base versions are restored and files the
// pull request added are deleted.

import { chmod, lstat, readdir } from 'node:fs/promises';
import path from 'node:path';

import type {
  ColleagueCheckout,
  ColleagueCheckoutResult,
  ColleagueCheckoutScope,
  PrRef,
} from '@ambrosio/app-reviews';
import { appError, err, ok, type Result } from '@ambrosio/kernel';

import { Git, isGitSha, type GitOptions } from './git.js';
import { runHardenedGit, type HardenedGitInput } from './hardened-git-runner.js';

type ColleagueCheckoutSpec = Parameters<ColleagueCheckout['checkout']>[1];
type ColleagueDeniedAction = Parameters<ColleagueCheckout['checkout']>[2][number];

/** Paths whose pull-request versions are never loaded; matched with `*` and `**` globs. */
export const NEVER_LOAD_GLOBS: readonly string[] = [
  '**/.cursor/**',
  '**/.claude/**',
  '**/.codex/**',
  '**/.gemini/**',
  '**/.opencode/**',
  '**/.cursorrules',
  '**/AGENTS.md',
  '**/CLAUDE.md',
  '**/GEMINI.md',
  '**/.mcp.json',
  '**/mcp.json',
  '**/.husky/**',
  '**/.githooks/**',
  '**/.pre-commit-config.yaml',
  '**/lefthook.yml',
  '**/.eslintrc*',
  '**/eslint.config.*',
  '**/.prettierrc*',
];

const REMOTE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function globToRegExp(glob: string): RegExp {
  let source = '';
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index] ?? '';
    if (char === '*' && glob[index + 1] === '*') {
      if (glob[index + 2] === '/') {
        source += '(?:.*/)?';
        index += 2;
      } else {
        source += '.*';
        index += 1;
      }
    } else if (char === '*') {
      source += '[^/]*';
    } else {
      source += char.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${source}$`);
}

export function matchesAnyGlob(candidate: string, globs: readonly string[]): boolean {
  return globs.some((glob) => globToRegExp(glob).test(candidate));
}

export type PrReadPort = {
  view(
    repo: string,
    number: number,
  ): Promise<
    Result<{
      readonly title: string;
      readonly body: string;
      readonly baseRefName: string;
      readonly baseRefOid?: string | undefined;
    }>
  >;
  headSha(repo: string, number: number): Promise<Result<string>>;
};

export type GitColleagueCheckoutOptions = GitOptions & {
  /** Maps `owner/name` to the local clone, or null when the repository is not checked out. */
  readonly repoPathFor: (repo: string) => string | null;
  /** Absolute directory that holds the throwaway checkouts. */
  readonly checkoutRoot: string;
  readonly reader: PrReadPort;
  readonly remote?: string;
  readonly neverLoad?: readonly string[];
  readonly hardened?: Pick<HardenedGitInput, 'run' | 'runHome'>;
};

export class GitColleagueCheckout implements ColleagueCheckout {
  private readonly git: Git;
  private readonly remote: string;
  private readonly neverLoad: readonly string[];
  private readonly hardened: Pick<HardenedGitInput, 'run' | 'runHome'>;
  private readonly options: GitColleagueCheckoutOptions;

  constructor(options: GitColleagueCheckoutOptions) {
    this.options = options;
    this.git = new Git(options);
    this.remote = options.remote ?? 'origin';
    this.neverLoad = options.neverLoad ?? NEVER_LOAD_GLOBS;
    this.hardened = options.hardened ?? {};
  }

  async readHeadSha(ref: PrRef): Promise<Result<string>> {
    return this.options.reader.headSha(ref.repo, ref.number);
  }

  async checkout(
    ref: PrRef,
    spec: ColleagueCheckoutSpec,
    _deniedActions: readonly ColleagueDeniedAction[],
    scope?: ColleagueCheckoutScope,
  ): Promise<Result<ColleagueCheckoutResult>> {
    if (spec.ref !== `refs/pull/${ref.number}/head` || !isGitSha(spec.sha)) {
      return err(appError('validation_failed', 'Checkout reference or SHA is invalid'));
    }
    if (!REMOTE_PATTERN.test(this.remote)) {
      return err(appError('validation_failed', 'Remote name is invalid'));
    }
    const since = scope?.sinceHeadSha ?? null;
    if (since !== null && !isGitSha(since)) {
      return err(appError('validation_failed', 'Earlier head SHA is malformed'));
    }
    const repoPath = this.options.repoPathFor(ref.repo);
    if (repoPath === null) {
      return err(appError('not_found', 'Repository is not checked out locally'));
    }
    if (!path.isAbsolute(this.options.checkoutRoot)) {
      return err(appError('validation_failed', 'Checkout root must be absolute'));
    }

    const meta = await this.options.reader.view(ref.repo, ref.number);
    if (!meta.ok) {
      return meta;
    }

    const fetched = await this.git.exec(repoPath, [
      'fetch',
      '--no-recurse-submodules',
      '--no-tags',
      this.remote,
      spec.ref,
    ]);
    if (!fetched.ok) {
      return fetched;
    }
    const resolved = await this.git.exec(repoPath, [
      'rev-parse',
      '--verify',
      'FETCH_HEAD^{commit}',
    ]);
    if (!resolved.ok) {
      return resolved;
    }
    if (resolved.value.stdout.trim() !== spec.sha) {
      return err(
        appError('stale', 'The pull request head differs from the expected commit', {
          expected: spec.sha,
          fetched: resolved.value.stdout.trim(),
        }),
      );
    }

    const workspacePath = path.join(
      this.options.checkoutRoot,
      `pr-${ref.number}-${spec.sha.slice(0, 12)}`,
    );
    const removedOld = await this.removeCheckout(repoPath, workspacePath);
    if (!removedOld.ok) {
      return removedOld;
    }
    const added = await this.git.exec(repoPath, [
      'worktree',
      'add',
      '--detach',
      workspacePath,
      spec.sha,
    ]);
    if (!added.ok) {
      return added;
    }

    const prepared = await this.prepare(repoPath, workspacePath, spec.sha, since, meta.value);
    if (!prepared.ok) {
      await this.removeCheckout(repoPath, workspacePath);
      return prepared;
    }
    return ok({
      workspacePath,
      headSha: spec.sha,
      changedPaths: prepared.value.changedPaths,
      description: meta.value.body,
      ticketText: '',
      diffPathsAtHead: new Set(prepared.value.diffPaths),
      untrustedTexts: [
        { source: 'pr_title', text: meta.value.title },
        { source: 'pr_body', text: meta.value.body },
      ],
    });
  }

  /**
   * Restores the base version of every never-load path the pull request touched and deletes the
   * ones it added. Returns the paths that were changed back.
   */
  async applyBaseAgentConfig(
    worktreePath: string,
    baseSha: string,
    patterns: readonly string[] = this.neverLoad,
  ): Promise<Result<readonly string[]>> {
    if (!isGitSha(baseSha)) {
      return err(appError('validation_failed', 'Base SHA is malformed'));
    }
    const diff = await this.hardenedGit(worktreePath, [
      'diff',
      '--name-only',
      '--no-renames',
      '-z',
      baseSha,
      'HEAD',
      '--',
    ]);
    if (!diff.ok) {
      return diff;
    }
    const changed: string[] = [];
    for (const candidate of diff.value.split('\0').filter((entry) => entry.length > 0)) {
      if (!matchesAnyGlob(candidate, patterns)) {
        continue;
      }
      const inBase = await runHardenedGit({
        ...this.hardened,
        cwd: worktreePath,
        args: ['cat-file', '-e', `${baseSha}:${candidate}`],
      });
      if (!inBase.ok) {
        return inBase;
      }
      const applied = await this.hardenedGit(
        worktreePath,
        inBase.value.exitCode === 0
          ? ['checkout', baseSha, '--', candidate]
          : ['rm', '-q', '-f', '--', candidate],
      );
      if (!applied.ok) {
        return applied;
      }
      changed.push(candidate);
    }
    return ok(changed);
  }

  /** Restores write bits inside the checkout, then removes the worktree. */
  async removeCheckout(repoPath: string, workspacePath: string): Promise<Result<void>> {
    if (!(await pathExists(workspacePath))) {
      return ok(undefined);
    }
    await setModes(workspacePath, 0o755, 0o644);
    const removed = await this.git.exec(repoPath, ['worktree', 'remove', '--force', workspacePath]);
    if (!removed.ok) {
      return removed;
    }
    const pruned = await this.git.exec(repoPath, ['worktree', 'prune']);
    return pruned.ok ? ok(undefined) : pruned;
  }

  private async prepare(
    repoPath: string,
    workspacePath: string,
    headSha: string,
    since: string | null,
    meta: { readonly baseRefName: string; readonly baseRefOid?: string | undefined },
  ): Promise<
    Result<{ readonly changedPaths: readonly string[]; readonly diffPaths: readonly string[] }>
  > {
    const base = await this.resolveBase(repoPath, workspacePath, headSha, meta);
    if (!base.ok) {
      return base;
    }
    const restored = await this.applyBaseAgentConfig(workspacePath, base.value);
    if (!restored.ok) {
      return restored;
    }
    const full = await this.diffPaths(workspacePath, base.value, headSha);
    if (!full.ok) {
      return full;
    }
    const scoped = since === null ? full : await this.diffPaths(workspacePath, since, headSha);
    if (!scoped.ok) {
      return scoped;
    }
    const changedPaths = [...new Set([...scoped.value, ...restored.value])].sort();
    const locked = await lockTree(workspacePath);
    if (!locked.ok) {
      return locked;
    }
    return ok({ changedPaths, diffPaths: full.value });
  }

  private async resolveBase(
    repoPath: string,
    workspacePath: string,
    headSha: string,
    meta: { readonly baseRefName: string; readonly baseRefOid?: string | undefined },
  ): Promise<Result<string>> {
    const ref = await this.git.validateBranchName(repoPath, meta.baseRefName);
    if (!ref.ok) {
      return ref;
    }
    const fetchedBase = await this.git.exec(repoPath, [
      'fetch',
      '--no-recurse-submodules',
      '--no-tags',
      this.remote,
      `refs/heads/${meta.baseRefName}`,
    ]);
    if (!fetchedBase.ok) {
      return fetchedBase;
    }
    const parsed = await this.git.exec(repoPath, ['rev-parse', '--verify', 'FETCH_HEAD^{commit}']);
    if (!parsed.ok) {
      return parsed;
    }
    let tip = parsed.value.stdout.trim();
    if (meta.baseRefOid !== undefined && isGitSha(meta.baseRefOid)) {
      const known = await this.git.execStatus(repoPath, [
        'cat-file',
        '-e',
        `${meta.baseRefOid}^{commit}`,
      ]);
      if (!known.ok) {
        return known;
      }
      if (known.value.exitCode === 0) {
        tip = meta.baseRefOid;
      }
    }
    const common = await this.git.exec(repoPath, ['merge-base', tip, headSha]);
    if (!common.ok) {
      return common;
    }
    const sha = common.value.stdout.trim();
    return isGitSha(sha)
      ? ok(sha)
      : err(appError('external_failed', 'Common ancestor was not a commit'));
  }

  private async diffPaths(
    cwd: string,
    from: string,
    to: string,
  ): Promise<Result<readonly string[]>> {
    const out = await this.hardenedGit(cwd, [
      'diff',
      '--name-only',
      '--no-renames',
      '-z',
      from,
      to,
      '--',
    ]);
    if (!out.ok) {
      return out;
    }
    return ok(out.value.split('\0').filter((entry) => entry.length > 0));
  }

  private async hardenedGit(cwd: string, args: readonly string[]): Promise<Result<string>> {
    const out = await runHardenedGit({ ...this.hardened, cwd, args });
    if (!out.ok) {
      return out;
    }
    if (out.value.exitCode !== 0) {
      return err(
        appError('external_failed', 'git command failed in the checkout', {
          exitCode: out.value.exitCode,
          stderrExcerpt: out.value.stderr,
        }),
      );
    }
    return ok(out.value.stdout);
  }
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await lstat(target);
    return true;
  } catch {
    return false;
  }
}

async function setModes(root: string, dirMode: number, fileMode: number): Promise<void> {
  const stats = await lstat(root);
  if (stats.isSymbolicLink()) {
    return;
  }
  if (!stats.isDirectory()) {
    await chmod(root, fileMode);
    return;
  }
  await chmod(root, 0o755);
  for (const entry of await readdir(root)) {
    await setModes(path.join(root, entry), dirMode, fileMode);
  }
  await chmod(root, dirMode);
}

async function lockTree(root: string): Promise<Result<void>> {
  try {
    await setModes(root, 0o555, 0o444);
    return ok(undefined);
  } catch (cause) {
    return err(appError('unavailable', 'Could not make the checkout read-only', undefined, cause));
  }
}
