// SPDX-License-Identifier: Apache-2.0
// Read-only ask and plan turns for the agent gateway, run through the Cursor CLI.

import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { CursorTurnPort } from '@ambrosio/app-platform';
import { type AppError, type Result } from '@ambrosio/kernel';
import type { AgentEvent, AgentTurnRequest } from '@ambrosio/schemas';

import { redactText } from '../../secrets/redact.js';
import type { SecretStore } from '../../secrets/keychain.js';
import { buildMinimalEnv } from '../../system/env.js';
import {
  HARNESS_MAX_OUTPUT_BYTES,
  runProcess,
  type ProcessResult,
  type ProcessSpec,
} from '../../system/process.js';
import { CLI_KILL_GRACE_MS, checkSpawnEnvironment, type SpawnStreamingFn } from '../cli-turn.js';

import { CURSOR_CLI_BINDINGS } from './cli-runner.js';
import { mapLineToAgentEvents, parseStreamJsonLine } from './stream-json.js';

/** Default chosen: ten minutes for one ask or plan turn. */
export const ASK_TURN_TIMEOUT_MS = 600_000 as const;

export type CursorAskTurnsOptions = {
  readonly spawn: SpawnStreamingFn;
  readonly runProcess?: (spec: ProcessSpec) => Promise<Result<ProcessResult>>;
  readonly secrets: SecretStore;
  readonly timeoutMs?: number;
};

function errorEvent(error: AppError): AgentEvent {
  return { type: 'error', code: error.code, message: error.message };
}

export class CursorAskTurns implements CursorTurnPort {
  readonly #options: CursorAskTurnsOptions;
  #binaryReady = false;

  constructor(options: CursorAskTurnsOptions) {
    this.#options = options;
  }

  /** Probes the binary and caches the answer that `available` reports. */
  async refresh(): Promise<boolean> {
    const probe = this.#options.runProcess ?? runProcess;
    const result = await probe({
      command: CURSOR_CLI_BINDINGS.binary,
      args: CURSOR_CLI_BINDINGS.versionArgs,
      cwd: os.tmpdir(),
      timeoutMs: 10_000,
    });
    this.#binaryReady = result.ok;
    return this.available();
  }

  /** False until the binary was found and ask and plan modes are proven read-only. */
  available(): boolean {
    // SPIKE(POC-11): ask and plan modes expose no write or shell tool
    return this.#binaryReady && CURSOR_CLI_BINDINGS.askModesReadOnly;
  }

  async *turn(req: AgentTurnRequest, signal: AbortSignal): AsyncIterable<AgentEvent> {
    if (req.mode !== 'ask' && req.mode !== 'plan') {
      yield {
        type: 'error',
        code: 'validation_failed',
        message: 'Only ask and plan turns run here',
      };
      return;
    }
    if (!this.available()) {
      yield { type: 'unavailable', reason: 'ask_mode_unavailable' };
      return;
    }
    if (signal.aborted) {
      yield { type: 'error', code: 'cancelled', message: 'The turn was cancelled' };
      return;
    }
    const authEnvName = CURSOR_CLI_BINDINGS.authEnvName;
    const credential = await this.#options.secrets.get(CURSOR_CLI_BINDINGS.credentialKey);
    if (signal.aborted) {
      yield { type: 'error', code: 'cancelled', message: 'The turn was cancelled' };
      return;
    }
    if (!credential.ok) {
      yield errorEvent(credential.error);
      return;
    }
    if (credential.value === null) {
      yield { type: 'unavailable', reason: 'credential_missing' };
      return;
    }
    const secret = credential.value.reveal();
    const home = await mkdtemp(path.join(os.tmpdir(), 'ambrosio-ask-home-'));
    if (signal.aborted) {
      await rm(home, { recursive: true, force: true });
      yield { type: 'error', code: 'cancelled', message: 'The turn was cancelled' };
      return;
    }
    try {
      const env = buildMinimalEnv({ HOME: home, [authEnvName]: secret });
      if (!env.ok) {
        yield errorEvent(env.error);
        return;
      }
      const envCheck = checkSpawnEnvironment(env.value, [authEnvName], [authEnvName]);
      if (!envCheck.ok) {
        yield errorEvent(envCheck.error);
        return;
      }
      const args = [
        '-p',
        req.prompt,
        '--output-format',
        'stream-json',
        CURSOR_CLI_BINDINGS.modeFlag,
        req.mode,
        ...(req.cursorChatId === undefined
          ? []
          : [CURSOR_CLI_BINDINGS.resumeFlag, req.cursorChatId]),
      ];
      if (signal.aborted) {
        yield { type: 'error', code: 'cancelled', message: 'The turn was cancelled' };
        return;
      }
      const started = await this.#options.spawn({
        command: CURSOR_CLI_BINDINGS.binary,
        args,
        cwd: req.workspacePath,
        env: env.value,
        maxOutputBytes: HARNESS_MAX_OUTPUT_BYTES,
      });
      if (!started.ok) {
        yield started.error.code === 'unavailable'
          ? { type: 'unavailable', reason: 'binary_not_found' }
          : errorEvent(started.error);
        return;
      }
      const proc = started.value;
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      const stop = (): void => {
        proc.kill('SIGTERM');
        killTimer ??= setTimeout(() => {
          proc.kill('SIGKILL');
        }, CLI_KILL_GRACE_MS);
      };
      const onAbort = (): void => {
        proc.kill('SIGKILL');
      };
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) {
        onAbort();
      }
      const timeout = setTimeout(stop, this.#options.timeoutMs ?? ASK_TURN_TIMEOUT_MS);
      const redact = (value: string): string => redactText(value, [secret]);
      try {
        for await (const raw of proc.lines) {
          const parsed = parseStreamJsonLine(raw);
          if (parsed.ok) {
            yield* mapLineToAgentEvents(parsed.value, redact);
          }
        }
        const exit = await proc.exit;
        if (signal.aborted) {
          yield { type: 'error', code: 'cancelled', message: 'The turn was cancelled' };
        } else if (exit.outputLimitExceeded) {
          yield {
            type: 'error',
            code: 'external_failed',
            message: 'The turn output was too large',
          };
        } else if (exit.code !== 0) {
          const stderr = proc.stderr();
          if (CURSOR_CLI_BINDINGS.notLoggedInPattern.test(stderr)) {
            yield { type: 'unavailable', reason: 'not_logged_in' };
          } else if (CURSOR_CLI_BINDINGS.quotaPattern.test(stderr)) {
            yield { type: 'unavailable', reason: 'quota_exhausted' };
          } else {
            yield {
              type: 'error',
              code: 'external_failed',
              message: `The agent exited with status ${String(exit.code ?? -1)}`,
            };
          }
        }
      } finally {
        clearTimeout(timeout);
        if (killTimer !== undefined) {
          clearTimeout(killTimer);
        }
        signal.removeEventListener('abort', onAbort);
        proc.kill('SIGKILL');
      }
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }
}
