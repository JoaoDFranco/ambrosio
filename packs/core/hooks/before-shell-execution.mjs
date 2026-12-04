// SPDX-License-Identifier: Apache-2.0
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  appendHookLog,
  denyRunDirUnavailable,
  failClosedWithLog,
  failureReason,
  HOOK_DENY_EXIT_CODE,
  loadPolicy,
  parsePayload,
  readStdin,
  redact,
  resolveRunDir,
  resolveWorktree,
  respond,
} from './lib/io.mjs';
import { decideShell, normalizeWriteRoots, scanSecrets } from './lib/policy.mjs';

const EVENT = 'beforeShellExecution';
const HOOK_NAME = 'beforeShellExecution';
const TIMEOUT_MS = 5000;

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
  /** @type {{ runDir: string | null, policyHash: string | null }} */
  const state = { runDir: null, policyHash: null };

  let timer;
  try {
    const work = async () => {
      const run = resolveRunDir(env, fs);
      if (!run.ok) {
        return denyRunDirUnavailable(EVENT);
      }
      const root = run.runDir;
      state.runDir = root;
      const loaded = loadPolicy(root, fs);
      state.policyHash = loaded.policyHash;
      if (!loaded.ok || !loaded.policy) {
        appendHookLog(
          root,
          {
            hook: HOOK_NAME,
            decision: 'deny',
            reason: loaded.reason,
            subject: '[REDACTED]',
            policyHash: loaded.policyHash,
          },
          now,
          fs,
        );
        return {
          stdout: respond(EVENT, 'deny', 'Tool policy unavailable'),
          exitCode: HOOK_DENY_EXIT_CODE,
        };
      }
      const stdinText = await readStdin(options.stdin ?? '', timeoutMs);
      const parsed = parsePayload(EVENT, stdinText);
      if (!parsed.ok) {
        return failClosedWithLog(EVENT, state, parsed.reason, now, fs);
      }
      const command = parsed.payload.command;
      const writeRoots = normalizeWriteRoots(resolveWorktree(argv, cwd), loaded.policy.writeRoots);
      let decision = decideShell({ ...loaded.policy, writeRoots }, command);
      const secrets = scanSecrets(command);
      if (secrets.found) {
        decision = { decision: 'deny', reason: 'secret_detected' };
      }
      const logResult = appendHookLog(
        root,
        {
          hook: HOOK_NAME,
          decision: decision.decision,
          reason: decision.reason,
          subject: redact(command),
          policyHash: loaded.policyHash,
        },
        now,
        fs,
      );
      if (!logResult.ok) {
        return {
          stdout: respond(EVENT, 'deny', 'Hook log unavailable'),
          exitCode: HOOK_DENY_EXIT_CODE,
        };
      }
      if (decision.decision === 'deny') {
        return {
          stdout: respond(EVENT, 'deny', decision.reason),
          exitCode: HOOK_DENY_EXIT_CODE,
        };
      }
      return { stdout: respond(EVENT, 'allow'), exitCode: 0 };
    };

    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('timeout')), timeoutMs);
    });
    return await Promise.race([work(), timeout]);
  } catch (error) {
    return failClosedWithLog(EVENT, state, failureReason(error), now, fs);
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

const modulePath = fileURLToPath(import.meta.url);
if (process.argv[1] && resolve(process.argv[1]) === modulePath) {
  run({ stdin: process.stdin }).then((result) => {
    process.stdout.write(result.stdout);
    process.exit(result.exitCode);
  });
}
