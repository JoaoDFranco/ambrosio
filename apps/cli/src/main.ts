// SPDX-License-Identifier: Apache-2.0
/** Entry point of the `ambrosio` binary. */

import { realpathSync } from 'node:fs';
import os from 'node:os';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import type { Clock } from '@ambrosio/kernel';

import { COMMAND_MODULES } from './commands/index.js';
import { createCliContext, type ExecFn } from './context.js';
import { createCliExec } from './exec.js';
import type { OutputStream } from './output.js';
import { runCli } from './program.js';

export type MainDeps = {
  readonly env: NodeJS.ProcessEnv;
  readonly osHomeDir: string;
  readonly stdout: OutputStream;
  readonly stderr: OutputStream;
  readonly isTty: boolean;
  readonly fetch: typeof fetch;
  readonly exec: ExecFn;
  readonly now: Clock;
  readonly stdin?: NodeJS.ReadStream;
};

function realDeps(): MainDeps {
  return {
    env: process.env,
    osHomeDir: os.homedir(),
    stdout: { write: (chunk) => void process.stdout.write(chunk) },
    stderr: { write: (chunk) => void process.stderr.write(chunk) },
    isTty: process.stdin.isTTY === true && process.stdout.isTTY === true,
    fetch: globalThis.fetch,
    exec: createCliExec(),
    now: { now: () => new Date() },
    stdin: process.stdin,
  };
}

/**
 * Runs the CLI for a full process argv (`node`, the script, then the arguments) and resolves with
 * the exit code. Tests pass their own dependencies; the binary passes the real ones.
 */
export async function main(argv: readonly string[], deps: MainDeps = realDeps()): Promise<number> {
  const ctx = createCliContext({
    env: deps.env,
    osHomeDir: deps.osHomeDir,
    stdout: deps.stdout,
    stderr: deps.stderr,
    isTty: deps.isTty,
    fetch: deps.fetch,
    exec: deps.exec,
    now: deps.now,
    ...(deps.stdin === undefined ? {} : { stdin: deps.stdin }),
  });
  return runCli(argv.slice(2), COMMAND_MODULES, ctx);
}

function isRunDirectly(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) {
    return false;
  }
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isRunDirectly()) {
  main(process.argv)
    .then((code) => {
      process.exitCode = code;
    })
    .catch((cause: unknown) => {
      process.stderr.write(
        `ambrosio: unexpected failure: ${cause instanceof Error ? cause.message : 'unknown error'}\n`,
      );
      process.exitCode = 1;
    });
}
