// SPDX-License-Identifier: Apache-2.0
// Runs colleague pull-request code only through the sandbox script: no network, read-only
// checkout, dropped capabilities. Nothing from the parent environment reaches the container.

import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { ToggleReader } from '@ambrosio/app-kit';
import { appError, err, ok, sha256Hex, type AppError, type Result } from '@ambrosio/kernel';

import { resolveInside } from '../fs/safe-path.js';
import { buildMinimalEnv } from '../system/env.js';
import { redactSecrets } from '../system/logger.js';
import { runProcess } from '../system/process.js';

/** Sandbox script that wraps `docker run` with the isolation flags. */
export const SANDBOX_SCRIPT_PATH = fileURLToPath(
  new URL('../../../../docker/sandbox/run-sandboxed.sh', import.meta.url),
);

/** Default chosen: locally built sandbox image tag. */
export const SANDBOX_IMAGE = 'ambrosio-sandbox:local';

/** Default chosen: enough processes for a test run, low enough to stop fork bombs. */
export const SANDBOX_LIMITS = {
  pidsLimit: 128,
  memory: '1g',
  cpus: '2',
  tmpSize: '64m',
} as const;

/** Default chosen: ten minutes bounds a full test run. */
export const SANDBOX_DEFAULT_TIMEOUT_SEC = 600;

/** Default chosen: one mebibyte of output is plenty for a test report and bounds memory use. */
export const SANDBOX_OUTPUT_CAP_BYTES = 1_048_576;

/** Extra time the host waits beyond the script's own timeout before it gives up on the script. */
const HOST_TIMEOUT_MARGIN_MS = 15_000;

const CONTAINER_NAME_PREFIX = 'ambrosio-sandbox-';

/** Exit status of `timeout(1)` when the command timed out. */
const TIMEOUT_EXIT_CODE = 124;

export type SandboxRunResult = {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly durationMs: number;
  readonly truncated: boolean;
};

export type SandboxRunInput = {
  readonly checkoutPath: string;
  readonly command: readonly string[];
  readonly timeoutSec: number;
  readonly externalPr: boolean;
};

export type DockerSandboxRunnerDeps = {
  readonly toggles: Pick<ToggleReader, 'isOn'>;
  /** The only directory under which a checkout may live; handed to the script as its allowed root. */
  readonly allowedRoot: string;
  readonly scriptPath?: string;
  readonly image?: string;
};

/** Deterministic container name for one checkout and command, so a timed-out run can be killed. */
export function sandboxContainerName(checkoutPath: string, command: readonly string[]): string {
  const digest = sha256Hex(JSON.stringify([checkoutPath, command])).slice(0, 16);
  return `${CONTAINER_NAME_PREFIX}${digest}`;
}

function capText(text: string): { readonly text: string; readonly truncated: boolean } {
  const redacted = redactSecrets(text);
  const buffer = Buffer.from(redacted, 'utf8');
  if (buffer.length <= SANDBOX_OUTPUT_CAP_BYTES) {
    return { text: redacted, truncated: false };
  }
  return { text: buffer.subarray(0, SANDBOX_OUTPUT_CAP_BYTES).toString('utf8'), truncated: true };
}

function exitCodeOf(error: AppError): number | undefined {
  const value = error.details?.['exitCode'];
  return typeof value === 'number' ? value : undefined;
}

export class DockerSandboxRunner {
  readonly #deps: DockerSandboxRunnerDeps;

  constructor(deps: DockerSandboxRunnerDeps) {
    this.#deps = deps;
  }

  async run(input: SandboxRunInput): Promise<Result<SandboxRunResult>> {
    if (!this.#deps.toggles.isOn('review.others.execute')) {
      return err(appError('toggle_off', 'Running colleague code is switched off'));
    }
    if (input.externalPr) {
      return err(appError('forbidden', 'Code from external pull requests is never executed'));
    }
    if (!path.isAbsolute(input.checkoutPath) || input.checkoutPath.includes('\0')) {
      return err(appError('validation_failed', 'Checkout path must be absolute'));
    }
    const relative = path.relative(this.#deps.allowedRoot, input.checkoutPath);
    if (relative.startsWith('..') || path.isAbsolute(relative)) {
      return err(appError('forbidden', 'Checkout path is outside the allowed root'));
    }
    const resolved = await resolveInside(this.#deps.allowedRoot, relative === '' ? '.' : relative);
    if (!resolved.ok) {
      return resolved;
    }
    if (input.command.length === 0 || input.command.some((part) => part.length === 0)) {
      return err(appError('validation_failed', 'Sandbox command must not be empty'));
    }
    if (!Number.isSafeInteger(input.timeoutSec) || input.timeoutSec <= 0) {
      return err(appError('validation_failed', 'Sandbox timeout must be a positive integer'));
    }

    const base = buildMinimalEnv();
    if (!base.ok) {
      return base;
    }
    const env: Record<string, string> = {
      AMBROSIO_HOME: this.#deps.allowedRoot,
      PATH: base.value['PATH'] ?? '/usr/local/bin:/usr/bin:/bin',
      AMBROSIO_SANDBOX_IMAGE: this.#deps.image ?? SANDBOX_IMAGE,
      AMBROSIO_SANDBOX_PIDS_LIMIT: String(SANDBOX_LIMITS.pidsLimit),
      AMBROSIO_SANDBOX_MEMORY: SANDBOX_LIMITS.memory,
      AMBROSIO_SANDBOX_CPUS: SANDBOX_LIMITS.cpus,
      AMBROSIO_SANDBOX_TMP_SIZE: SANDBOX_LIMITS.tmpSize,
      AMBROSIO_SANDBOX_TIMEOUT_SECONDS: String(input.timeoutSec),
    };

    const ran = await runProcess({
      command: this.#deps.scriptPath ?? SANDBOX_SCRIPT_PATH,
      args: [resolved.value, ...input.command],
      cwd: resolved.value,
      timeoutMs: input.timeoutSec * 1000 + HOST_TIMEOUT_MARGIN_MS,
      maxOutputBytes: SANDBOX_OUTPUT_CAP_BYTES * 2,
      env,
    });

    if (ran.ok) {
      return this.#finish(
        ran.value.exitCode,
        ran.value.stdout,
        ran.value.stderr,
        ran.value.durationMs,
      );
    }
    if (ran.error.code === 'timeout') {
      await this.#killContainer(resolved.value, input.command);
      return err(appError('timeout', 'Sandboxed run exceeded its time limit'));
    }
    const exitCode = exitCodeOf(ran.error);
    if (exitCode !== undefined) {
      if (exitCode === TIMEOUT_EXIT_CODE) {
        await this.#killContainer(resolved.value, input.command);
        return err(appError('timeout', 'Sandboxed run exceeded its time limit'));
      }
      const excerpt = ran.error.details?.['stderrExcerpt'];
      return this.#finish(exitCode, '', typeof excerpt === 'string' ? excerpt : '', 0);
    }
    return ran;
  }

  #finish(
    exitCode: number,
    stdout: string,
    stderr: string,
    durationMs: number,
  ): Result<SandboxRunResult> {
    const out = capText(stdout);
    const errText = capText(stderr);
    return ok({
      exitCode,
      stdout: out.text,
      stderr: errText.text,
      durationMs,
      truncated: out.truncated || errText.truncated,
    });
  }

  async #killContainer(checkoutPath: string, command: readonly string[]): Promise<void> {
    const base = buildMinimalEnv();
    if (!base.ok) {
      return;
    }
    await runProcess({
      command: 'docker',
      args: ['kill', sandboxContainerName(checkoutPath, command)],
      cwd: path.isAbsolute(checkoutPath) ? checkoutPath : this.#deps.allowedRoot,
      timeoutMs: 30_000,
      env: { PATH: base.value['PATH'] ?? '/usr/local/bin:/usr/bin:/bin' },
    });
  }
}
