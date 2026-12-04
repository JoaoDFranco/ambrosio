// SPDX-License-Identifier: Apache-2.0
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  appendHookLog,
  loadPolicy,
  parsePayload,
  readStdin,
  redact,
  resolveRunDir,
  resolveWorktree,
  respond,
} from './lib/io.mjs';
import { decideFileEdit, normalizeWriteRoots } from './lib/policy.mjs';

const EVENT = 'afterFileEdit';
const HOOK_NAME = 'afterFileEdit';
const TIMEOUT_MS = 5000;

function toRelative(worktree, filePath) {
  if (!filePath.startsWith('/')) {
    return filePath.replace(/\\/g, '/');
  }
  return relative(worktree, filePath).replace(/\\/g, '/');
}

/**
 * @param {{ argv?: string[], cwd?: string, stdin?: string | NodeJS.ReadableStream, env?: Record<string, string | undefined>, now?: () => string, fs?: object, timeoutMs?: number }} options
 */
export async function run(options = {}) {
  const argv = options.argv ?? process.argv.slice(2);
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const now = options.now ?? (() => new Date().toISOString());
  const fs = options.fs ?? { readFileSync, existsSync, mkdirSync, appendFileSync };
  const timeoutMs = options.timeoutMs ?? TIMEOUT_MS;

  try {
    const run = resolveRunDir(env, fs);
    if (!run.ok) {
      return { stdout: respond(EVENT, 'allow'), exitCode: 0 };
    }
    const root = run.runDir;
    const worktree = resolveWorktree(argv, cwd);
    const loaded = loadPolicy(root, fs);
    const policy = loaded.ok ? loaded.policy : null;
    const policyHash = loaded.policyHash;
    let stdinText = '';
    try {
      stdinText = await readStdin(options.stdin ?? '', timeoutMs);
    } catch {
      appendHookLog(
        root,
        {
          hook: HOOK_NAME,
          decision: 'unparsable_payload',
          reason: 'stdin_read_failed',
          subject: '[REDACTED]',
          policyHash,
        },
        now,
        fs,
      );
      return { stdout: respond(EVENT, 'allow'), exitCode: 0 };
    }
    const parsed = parsePayload(EVENT, stdinText);
    if (!parsed.ok) {
      appendHookLog(
        root,
        {
          hook: HOOK_NAME,
          decision: 'unparsable_payload',
          reason: parsed.reason,
          subject: '[REDACTED]',
          policyHash,
        },
        now,
        fs,
      );
      return { stdout: respond(EVENT, 'allow'), exitCode: 0 };
    }
    if (!policy) {
      for (const filePath of parsed.payload.paths) {
        appendHookLog(
          root,
          {
            hook: HOOK_NAME,
            decision: 'violation',
            reason: 'policy_unavailable',
            subject: redact(toRelative(worktree, filePath)),
            policyHash,
          },
          now,
          fs,
        );
      }
      return { stdout: respond(EVENT, 'allow'), exitCode: 0 };
    }
    const writeRoots = normalizeWriteRoots(worktree, policy.writeRoots);
    const policyForEdit = { ...policy, writeRoots };
    for (const filePath of parsed.payload.paths) {
      const rel = toRelative(worktree, filePath);
      const decision = decideFileEdit(policyForEdit, rel);
      appendHookLog(
        root,
        {
          hook: HOOK_NAME,
          decision: decision.decision,
          reason: decision.reason,
          subject: redact(rel),
          policyHash,
        },
        now,
        fs,
      );
    }
    return { stdout: respond(EVENT, 'allow'), exitCode: 0 };
  } catch {
    return { stdout: respond(EVENT, 'allow'), exitCode: 0 };
  }
}

const modulePath = fileURLToPath(import.meta.url);
if (process.argv[1] && resolve(process.argv[1]) === modulePath) {
  run({ stdin: process.stdin }).then((result) => {
    process.stdout.write(result.stdout);
    process.exit(result.exitCode);
  });
}
