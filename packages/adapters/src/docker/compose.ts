// SPDX-License-Identifier: Apache-2.0
// Thin wrapper over `docker compose` for the local stack. Every call is an argv array run without
// a shell; a missing Docker installation is reported as `unavailable` with an install hint.

import path from 'node:path';

import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';

import { runProcess, type ProcessResult } from '../system/process.js';

/** Default chosen: starting a database stack can include an image pull, so allow five minutes. */
export const COMPOSE_UP_TIMEOUT_MS = 300_000;

/** Default chosen: stopping and status queries answer quickly, so allow one minute. */
export const COMPOSE_QUICK_TIMEOUT_MS = 60_000;

const DOCKER_INSTALL_HINT =
  'Docker is not available. Install Docker Desktop or Docker Engine and make sure the docker command is on PATH.';

export type ComposeServiceStatus = {
  readonly service: string;
  readonly state: string;
  readonly health: string | null;
};

export type ComposeStackConfig = {
  /** Absolute directory that holds the compose file. */
  readonly projectDirectory: string;
};

/** Arguments that select the compose project; later arguments follow. */
export function composeArgs(projectDirectory: string, rest: readonly string[]): readonly string[] {
  return ['compose', '--project-directory', projectDirectory, ...rest];
}

/** Replaces a missing-executable failure with an actionable install hint. */
export function withDockerHint(failure: AppError): AppError {
  if (failure.code === 'unavailable') {
    return appError('unavailable', DOCKER_INSTALL_HINT);
  }
  return failure;
}

/** Runs `docker` with the given arguments and maps a missing executable to the install hint. */
export async function runDocker(input: {
  readonly args: readonly string[];
  readonly cwd: string;
  readonly timeoutMs: number;
  readonly env?: Readonly<Record<string, string>>;
}): Promise<Result<ProcessResult>> {
  const ran = await runProcess({
    command: 'docker',
    args: input.args,
    cwd: input.cwd,
    timeoutMs: input.timeoutMs,
    ...(input.env === undefined ? {} : { env: input.env }),
  });
  if (!ran.ok) {
    return err(withDockerHint(ran.error));
  }
  return ran;
}

function parseStatusLines(stdout: string): Result<readonly ComposeServiceStatus[]> {
  const trimmed = stdout.trim();
  if (trimmed.length === 0) {
    return ok([]);
  }
  let records: unknown[];
  try {
    records = trimmed.startsWith('[')
      ? (JSON.parse(trimmed) as unknown[])
      : trimmed
          .split('\n')
          .filter((line) => line.trim().length > 0)
          .map((line) => JSON.parse(line) as unknown);
  } catch (cause) {
    return err(
      appError('external_failed', 'Compose status output is not valid JSON', undefined, cause),
    );
  }
  const statuses: ComposeServiceStatus[] = [];
  for (const record of records) {
    if (typeof record !== 'object' || record === null) {
      return err(appError('external_failed', 'Compose status entry is not an object'));
    }
    const entry = record as Record<string, unknown>;
    const service = entry['Service'];
    const state = entry['State'];
    const health = entry['Health'];
    if (typeof service !== 'string' || typeof state !== 'string') {
      return err(appError('external_failed', 'Compose status entry lacks a service or state'));
    }
    statuses.push({
      service,
      state,
      health: typeof health === 'string' && health.length > 0 ? health : null,
    });
  }
  return ok(statuses);
}

export class ComposeStack {
  readonly #projectDirectory: string;

  constructor(config: ComposeStackConfig) {
    this.#projectDirectory = config.projectDirectory;
  }

  async up(): Promise<Result<void>> {
    const validated = this.#validate();
    if (!validated.ok) {
      return validated;
    }
    const ran = await runDocker({
      args: composeArgs(this.#projectDirectory, ['up', '-d', '--wait']),
      cwd: this.#projectDirectory,
      timeoutMs: COMPOSE_UP_TIMEOUT_MS,
    });
    return ran.ok ? ok(undefined) : ran;
  }

  async down(): Promise<Result<void>> {
    const validated = this.#validate();
    if (!validated.ok) {
      return validated;
    }
    const ran = await runDocker({
      args: composeArgs(this.#projectDirectory, ['down']),
      cwd: this.#projectDirectory,
      timeoutMs: COMPOSE_QUICK_TIMEOUT_MS,
    });
    return ran.ok ? ok(undefined) : ran;
  }

  async status(): Promise<Result<readonly ComposeServiceStatus[]>> {
    const validated = this.#validate();
    if (!validated.ok) {
      return validated;
    }
    const ran = await runDocker({
      args: composeArgs(this.#projectDirectory, ['ps', '--format', 'json']),
      cwd: this.#projectDirectory,
      timeoutMs: COMPOSE_QUICK_TIMEOUT_MS,
    });
    if (!ran.ok) {
      return ran;
    }
    return parseStatusLines(ran.value.stdout);
  }

  #validate(): Result<void> {
    if (!path.isAbsolute(this.#projectDirectory)) {
      return err(appError('validation_failed', 'Compose project directory must be absolute'));
    }
    return ok(undefined);
  }
}
