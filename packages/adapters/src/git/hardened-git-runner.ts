// SPDX-License-Identifier: Apache-2.0
// Every git call made inside a run worktree goes through here. The worktree's own configuration is
// untrusted: filesystem monitors, hooks, ssh commands and external transports are switched off on
// the command line, global and system configuration are ignored, and the child environment is
// built from an allowlist so no inherited GIT_* variable or agent socket reaches git.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { appError, err, ok, type Result } from '@ambrosio/kernel';

import { runProcess, type ProcessResult, type ProcessSpec } from '../system/process.js';

export const HARDENED_GIT_TIMEOUT_MS = 60_000;
export const HARDENED_GIT_MAX_OUTPUT_BYTES = 4_194_304;

export const HARDENED_GIT_CONFIG: readonly string[] = [
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'core.sshCommand=/bin/false',
  '-c',
  'protocol.ext.allow=never',
];

const FALLBACK_PATH = '/usr/local/bin:/usr/bin:/bin';

/** Inherited search path reduced to absolute entries so a relative entry cannot pick the binary. */
function hardenedPath(): string {
  const absolute = (process.env['PATH'] ?? '')
    .split(path.delimiter)
    .filter((entry) => path.isAbsolute(entry));
  return absolute.length === 0 ? FALLBACK_PATH : absolute.join(path.delimiter);
}

export type HardenedGitInput = {
  readonly cwd: string;
  readonly args: readonly string[];
  /** Home directory for the child; a fresh empty temporary directory when omitted. */
  readonly runHome?: string;
  readonly run?: (spec: ProcessSpec) => Promise<Result<ProcessResult>>;
};

export type HardenedGitResult = {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
};

/**
 * Runs git with hardened configuration. A spawn failure returns `unavailable`; a non-zero exit is
 * reported in the result with its stderr rather than as an error.
 */
export async function runHardenedGit(input: HardenedGitInput): Promise<Result<HardenedGitResult>> {
  if (!path.isAbsolute(input.cwd)) {
    return err(appError('validation_failed', 'Working directory must be an absolute path'));
  }
  const run = input.run ?? runProcess;
  const ownedHome =
    input.runHome === undefined
      ? await mkdtemp(path.join(os.tmpdir(), 'ambrosio-git-home-'))
      : undefined;
  const home = input.runHome ?? ownedHome ?? os.tmpdir();
  try {
    const result = await run({
      command: 'git',
      args: [...HARDENED_GIT_CONFIG, ...input.args],
      cwd: input.cwd,
      env: {
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_OPTIONAL_LOCKS: '0',
        GIT_TERMINAL_PROMPT: '0',
        HOME: home,
        LANG: process.env['LANG'] ?? 'C.UTF-8',
        PATH: hardenedPath(),
      },
      timeoutMs: HARDENED_GIT_TIMEOUT_MS,
      maxOutputBytes: HARDENED_GIT_MAX_OUTPUT_BYTES,
    });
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
    return err(result.error);
  } finally {
    if (ownedHome !== undefined) {
      await rm(ownedHome, { recursive: true, force: true });
    }
  }
}
