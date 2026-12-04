// SPDX-License-Identifier: Apache-2.0
// Thin, defensive wrapper around the git executable for repository-level work. Hooks and
// filesystem monitors never run, the ssh transport stays available for fetches, prompts are disabled, and history-rewriting or publishing
// subcommands do not exist.

import path from 'node:path';

import { appError, err, ok, type Result } from '@ambrosio/kernel';

import { resolveInside } from '../fs/safe-path.js';
import { buildMinimalEnv } from '../system/env.js';
import { runProcess, type ProcessResult, type ProcessSpec } from '../system/process.js';

export const GIT_SHA_PATTERN = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/** Default chosen: git calls that touch the network or large trees get two minutes. */
export const GIT_TIMEOUT_MS = 120_000;
export const GIT_MAX_OUTPUT_BYTES = 8_388_608;

const DENIED_SUBCOMMANDS: ReadonlySet<string> = new Set(['push', 'merge', 'rebase', 'pull']);

const HARDENING_CONFIG: readonly string[] = [
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'protocol.ext.allow=never',
];

export type GitRunner = (spec: ProcessSpec) => Promise<Result<ProcessResult>>;

export type GitOptions = {
  readonly run?: GitRunner;
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
};

export type GitExecOptions = {
  readonly stdin?: string;
  readonly env?: Readonly<Record<string, string>>;
  /** Overrides the default network-capable command timeout. */
  readonly timeoutMs?: number;
};

export type GitStatusOutput = {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
};

export function isGitSha(value: string): boolean {
  return GIT_SHA_PATTERN.test(value);
}

/** Rejects empty, option-like and NUL-bearing values before they reach an argument list. */
export function validatePlainValue(value: string, label: string): Result<string> {
  if (value.length === 0 || value.startsWith('-') || value.includes('\0') || /[\r\n]/.test(value)) {
    return err(appError('validation_failed', `${label} is invalid`));
  }
  return ok(value);
}

/** Lexical check for a repository-relative path inside a commit: no traversal, no absolutes. */
export function validateTreePath(value: string): Result<string> {
  if (
    value.length === 0 ||
    value.includes('\0') ||
    /[\r\n]/.test(value) ||
    value.startsWith('-') ||
    path.isAbsolute(value) ||
    value.split('/').some((segment) => segment === '..' || segment === '.git')
  ) {
    return err(appError('validation_failed', 'Repository path is invalid'));
  }
  return ok(value);
}

export class Git {
  private readonly run: GitRunner;
  private readonly timeoutMs: number;
  private readonly maxOutputBytes: number;

  constructor(options: GitOptions = {}) {
    this.run = options.run ?? runProcess;
    this.timeoutMs = options.timeoutMs ?? GIT_TIMEOUT_MS;
    this.maxOutputBytes = options.maxOutputBytes ?? GIT_MAX_OUTPUT_BYTES;
  }

  /** Runs `git -C <repo> <args>`; a non-zero exit is an `external_failed` error. */
  async exec(
    repo: string,
    args: readonly string[],
    options: GitExecOptions = {},
  ): Promise<Result<ProcessResult>> {
    const subcommand = args[0] ?? '';
    if (subcommand === '' || subcommand.startsWith('-')) {
      return err(appError('validation_failed', 'git subcommand is required'));
    }
    if (DENIED_SUBCOMMANDS.has(subcommand) || args.includes('--amend')) {
      return err(appError('forbidden', 'This git operation is not allowed'));
    }
    if (!path.isAbsolute(repo)) {
      return err(appError('validation_failed', 'Repository path must be absolute'));
    }
    const env = buildMinimalEnv({
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_NOSYSTEM: '1',
      ...options.env,
    });
    if (!env.ok) {
      return env;
    }
    return this.run({
      command: 'git',
      args: ['-C', repo, ...HARDENING_CONFIG, ...args],
      cwd: repo,
      env: env.value,
      timeoutMs: options.timeoutMs ?? this.timeoutMs,
      maxOutputBytes: this.maxOutputBytes,
      ...(options.stdin === undefined ? {} : { stdin: options.stdin }),
    });
  }

  /** Like {@link exec} but a non-zero exit is returned as data instead of an error. */
  async execStatus(
    repo: string,
    args: readonly string[],
    options: GitExecOptions = {},
  ): Promise<Result<GitStatusOutput>> {
    const result = await this.exec(repo, args, options);
    if (result.ok) {
      return ok({
        exitCode: result.value.exitCode,
        stdout: result.value.stdout,
        stderr: result.value.stderr,
      });
    }
    const exitCode = result.error.details?.['exitCode'];
    if (typeof exitCode === 'number') {
      const stderr = result.error.details?.['stderrExcerpt'];
      return ok({ exitCode, stdout: '', stderr: typeof stderr === 'string' ? stderr : '' });
    }
    return result;
  }

  validateSha(sha: string): Result<string> {
    return isGitSha(sha) ? ok(sha) : err(appError('validation_failed', 'Commit SHA is malformed'));
  }

  /** Accepts a full SHA or a ref name that git itself considers well formed. */
  async validateRevision(repo: string, revision: string): Promise<Result<string>> {
    if (isGitSha(revision)) {
      return ok(revision);
    }
    return this.validateRefName(repo, revision);
  }

  async validateRefName(repo: string, ref: string): Promise<Result<string>> {
    const plain = validatePlainValue(ref, 'Reference');
    if (!plain.ok) {
      return plain;
    }
    if (ref.includes('@{')) {
      return err(appError('validation_failed', 'Reference is invalid'));
    }
    const checked = await this.execStatus(repo, ['check-ref-format', '--allow-onelevel', ref]);
    if (!checked.ok) {
      return checked;
    }
    return checked.value.exitCode === 0
      ? ok(ref)
      : err(appError('validation_failed', 'Reference is invalid'));
  }

  async validateBranchName(repo: string, branch: string): Promise<Result<string>> {
    const plain = validatePlainValue(branch, 'Branch');
    if (!plain.ok) {
      return plain;
    }
    if (branch.includes('@{')) {
      return err(appError('validation_failed', 'Branch is invalid'));
    }
    const checked = await this.execStatus(repo, ['check-ref-format', '--branch', branch]);
    if (!checked.ok) {
      return checked;
    }
    return checked.value.exitCode === 0
      ? ok(branch)
      : err(appError('validation_failed', 'Branch is invalid'));
  }

  /** Resolves a path under a repository root, rejecting traversal and symlink escapes. */
  resolvePath(root: string, relativePath: string): Promise<Result<string>> {
    return resolveInside(root, relativePath);
  }
}
