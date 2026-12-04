// SPDX-License-Identifier: Apache-2.0
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadPolicy, readStdin, resolveRunDir, respond } from './lib/io.mjs';

const RUN_CONTEXT_FILE = 'run-context.json';
const TIMEOUT_MS = 5000;

/**
 * @param {unknown} value
 */
function parseRunContext(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false };
  }
  if (typeof value.stepId !== 'string' || value.stepId.length === 0) {
    return { ok: false };
  }
  if (typeof value.contextPackPath !== 'string' || value.contextPackPath.length === 0) {
    return { ok: false };
  }
  if (!Array.isArray(value.outputs)) {
    return { ok: false };
  }
  for (const output of value.outputs) {
    if (output === null || typeof output !== 'object' || Array.isArray(output)) {
      return { ok: false };
    }
    if (typeof output.path !== 'string' || typeof output.schema !== 'string') {
      return { ok: false };
    }
  }
  return {
    ok: true,
    context: {
      stepId: value.stepId,
      contextPackPath: value.contextPackPath,
      outputs: value.outputs.map((o) => ({ path: o.path, schema: o.schema })),
    },
  };
}

/**
 * @param {{ stdin?: string | NodeJS.ReadableStream, env?: Record<string, string | undefined>, fs?: object, timeoutMs?: number }} options
 */
export async function run(options = {}) {
  const env = options.env ?? process.env;
  const fs = options.fs ?? { readFileSync, existsSync };
  const timeoutMs = options.timeoutMs ?? TIMEOUT_MS;

  const resolved = resolveRunDir(env, fs);
  if (!resolved.ok) {
    return { stdout: '', exitCode: 0 };
  }
  const root = resolved.runDir;
  try {
    await readStdin(options.stdin ?? '', timeoutMs);
  } catch {
    return { stdout: '', exitCode: 0 };
  }
  const loaded = loadPolicy(root, fs);
  if (!loaded.ok || !loaded.policy) {
    return { stdout: '', exitCode: 0 };
  }
  const contextPath = join(root, 'context', resolved.stepId, RUN_CONTEXT_FILE);
  if (!fs.existsSync(contextPath)) {
    return { stdout: '', exitCode: 0 };
  }
  let raw;
  try {
    raw = fs.readFileSync(contextPath, 'utf8');
  } catch {
    return { stdout: '', exitCode: 0 };
  }
  let json;
  try {
    json = JSON.parse(raw);
  } catch {
    return { stdout: '', exitCode: 0 };
  }
  const parsed = parseRunContext(json);
  if (!parsed.ok) {
    return { stdout: '', exitCode: 0 };
  }
  const summary = {
    runId: loaded.policy.runId,
    stepId: loaded.policy.stepId,
    contextStepId: parsed.context.stepId,
    contextPackPath: parsed.context.contextPackPath,
    outputs: parsed.context.outputs,
  };
  return {
    stdout: respond('sessionStart', 'allow', JSON.stringify(summary)),
    exitCode: 0,
  };
}

const modulePath = fileURLToPath(import.meta.url);
if (process.argv[1] && resolve(process.argv[1]) === modulePath) {
  run({ stdin: process.stdin }).then((result) => {
    process.stdout.write(result.stdout);
    process.exit(result.exitCode);
  });
}
