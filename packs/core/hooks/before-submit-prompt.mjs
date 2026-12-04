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
  resolveRunDir,
  respond,
} from './lib/io.mjs';
import { PII_ACTION, scanPii, scanSecrets } from './lib/policy.mjs';

const EVENT = 'beforeSubmitPrompt';
const HOOK_NAME = 'beforeSubmitPrompt';
const TIMEOUT_MS = 5000;

/**
 * @param {{ stdin?: string | NodeJS.ReadableStream, env?: Record<string, string | undefined>, now?: () => string, fs?: object, timeoutMs?: number }} options
 */
export async function run(options = {}) {
  const env = options.env ?? process.env;
  const now = options.now ?? (() => new Date().toISOString());
  const fs = options.fs ?? { readFileSync, existsSync, appendFileSync, mkdirSync };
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
          stdout: respond(EVENT, 'block', 'Tool policy unavailable'),
          exitCode: HOOK_DENY_EXIT_CODE,
        };
      }
      const stdinText = await readStdin(options.stdin ?? '', timeoutMs);
      const parsed = parsePayload(EVENT, stdinText);
      if (!parsed.ok) {
        return failClosedWithLog(EVENT, state, parsed.reason, now, fs);
      }
      const prompt = parsed.payload.prompt;
      const secrets = scanSecrets(prompt);
      const pii = scanPii(prompt);
      const subject = JSON.stringify({
        length: prompt.length,
        kinds: secrets.kinds,
        pii,
        pii_action: PII_ACTION,
      });
      if (secrets.found) {
        appendHookLog(
          root,
          {
            hook: HOOK_NAME,
            decision: 'deny',
            reason: 'secret_detected',
            subject,
            policyHash: loaded.policyHash,
          },
          now,
          fs,
        );
        return {
          stdout: respond(EVENT, 'block', 'Secret-like content blocked'),
          exitCode: HOOK_DENY_EXIT_CODE,
        };
      }
      const logResult = appendHookLog(
        root,
        {
          hook: HOOK_NAME,
          decision: 'allow',
          reason: 'prompt_accepted',
          subject,
          policyHash: loaded.policyHash,
        },
        now,
        fs,
      );
      if (!logResult.ok) {
        return {
          stdout: respond(EVENT, 'block', 'Hook log unavailable'),
          exitCode: HOOK_DENY_EXIT_CODE,
        };
      }
      return { stdout: respond(EVENT, 'continue'), exitCode: 0 };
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

export { PII_ACTION };

const modulePath = fileURLToPath(import.meta.url);
if (process.argv[1] && resolve(process.argv[1]) === modulePath) {
  run({ stdin: process.stdin }).then((result) => {
    process.stdout.write(result.stdout);
    process.exit(result.exitCode);
  });
}
