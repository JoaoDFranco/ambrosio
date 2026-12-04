// SPDX-License-Identifier: Apache-2.0
// The server process: loads configuration, runs the start-up checks, builds the container,
// serves the loopback HTTP application and the background workers, and shuts down on a signal.

import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { isDevMode, isOssDemo } from './dev/dev-container.js';
import { runDevServer } from './dev/dev-main.js';
import { createRealDeps } from './real-deps.js';
import { serve, type ServerDeps } from './server-core.js';

/** Runs the server to completion and resolves with the process exit code. */
export async function runServer(
  env: Readonly<Record<string, string | undefined>>,
  deps: ServerDeps,
): Promise<number> {
  if (isDevMode(env) || isOssDemo(env)) {
    return runDevServer(env, deps);
  }
  return serve(env, deps);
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
  void runServer(process.env, createRealDeps()).then((code) => {
    process.exit(code);
  });
}
