// SPDX-License-Identifier: Apache-2.0
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { StringDecoder } from 'node:string_decoder';

import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';
import { FORBIDDEN_CLI_FLAGS } from '@ambrosio/schemas';

import { buildMinimalEnv } from './env.js';
import { redactSecrets } from './logger.js';

/** Default chosen: five-minute cap when a run omits an explicit timeout. */
export const DEFAULT_PROCESS_TIMEOUT_MS = 300_000 as const;

/** Default chosen: ten mebibytes of combined stdout and stderr when no limit is set. */
export const DEFAULT_MAX_OUTPUT_BYTES = 10_485_760 as const;

/** Grace period after SIGTERM before SIGKILL on timeout. */
export const PROCESS_SIGKILL_GRACE_MS = 5_000 as const;

export type ProcessSpec = {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly timeoutMs?: number;
  readonly maxOutputBytes?: number;
  readonly env?: Readonly<Record<string, string>>;
  readonly stdin?: string | Uint8Array;
  readonly signal?: AbortSignal;
};

export type ProcessResult = {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly durationMs: number;
};

function sanitizeError(error: AppError): AppError {
  const safeMessage = redactSecrets(error.message);
  const safeDetails =
    error.details === undefined
      ? undefined
      : (redactRecord(error.details) as Readonly<Record<string, unknown>>);
  return appError(error.code, safeMessage, safeDetails);
}

function redactRecord(record: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const redacted: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (typeof value === 'string') {
      redacted[key] = redactSecrets(value);
    } else if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      redacted[key] = redactRecord(value as Readonly<Record<string, unknown>>);
    } else {
      redacted[key] = value;
    }
  }
  return redacted;
}

function isForbiddenArgument(arg: string): boolean {
  for (const flag of FORBIDDEN_CLI_FLAGS) {
    if (arg === flag || arg.startsWith(flag)) {
      return true;
    }
  }
  return false;
}

function validateCwd(cwd: string): Result<void> {
  if (cwd.trim() === '' || !path.isAbsolute(cwd)) {
    return err(
      sanitizeError(
        appError('validation_failed', 'Process working directory must be an absolute path'),
      ),
    );
  }
  return ok(undefined);
}

function validateArgs(args: readonly string[]): Result<void> {
  for (const arg of args) {
    if (isForbiddenArgument(arg)) {
      return err(
        sanitizeError(appError('forbidden', 'Process arguments include a forbidden flag')),
      );
    }
  }
  return ok(undefined);
}

const MAX_TIMER_DELAY_MS = 2_147_483_647;

function validateLimits(timeoutMs: number, maxOutputBytes: number): Result<void> {
  const timeoutValid =
    Number.isSafeInteger(timeoutMs) && timeoutMs > 0 && timeoutMs <= MAX_TIMER_DELAY_MS;
  const outputValid = Number.isSafeInteger(maxOutputBytes) && maxOutputBytes > 0;
  if (!timeoutValid || !outputValid) {
    return err(
      sanitizeError(
        appError(
          'validation_failed',
          'Process timeout and output limit must be positive integers within range',
        ),
      ),
    );
  }
  return ok(undefined);
}

/** Runs a child process without a shell, capped output, timeout, and minimal environment. */
export function runProcess(spec: ProcessSpec): Promise<Result<ProcessResult>> {
  const cwdResult = validateCwd(spec.cwd);
  if (!cwdResult.ok) {
    return Promise.resolve(cwdResult as Result<ProcessResult>);
  }
  const argsResult = validateArgs(spec.args);
  if (!argsResult.ok) {
    return Promise.resolve(argsResult as Result<ProcessResult>);
  }

  const envResult = buildMinimalEnv(spec.env);
  if (!envResult.ok) {
    return Promise.resolve(envResult);
  }

  const timeoutMs = spec.timeoutMs ?? DEFAULT_PROCESS_TIMEOUT_MS;
  const maxOutputBytes = spec.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const limitsResult = validateLimits(timeoutMs, maxOutputBytes);
  if (!limitsResult.ok) {
    return Promise.resolve(limitsResult as Result<ProcessResult>);
  }

  if (spec.signal?.aborted === true) {
    return Promise.resolve(err(sanitizeError(appError('cancelled', 'Process run was aborted'))));
  }

  return new Promise((resolve) => {
    const startedAt = performance.now();
    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdout = '';
    let stderr = '';
    let settled = false;
    let killReason: 'timeout' | 'output_limit' | 'abort' | undefined;
    let timeoutHandle: NodeJS.Timeout | undefined;
    let graceHandle: NodeJS.Timeout | undefined;
    let child: ChildProcessWithoutNullStreams | undefined;
    let processExited = false;

    const clearTimers = (): void => {
      if (timeoutHandle !== undefined) {
        clearTimeout(timeoutHandle);
        timeoutHandle = undefined;
      }
      if (graceHandle !== undefined) {
        clearTimeout(graceHandle);
        graceHandle = undefined;
      }
    };

    const killProcess = (signal: NodeJS.Signals): void => {
      if (processExited || child === undefined) {
        return;
      }
      try {
        child.kill(signal);
      } catch {
        // ignore kill races
      }
    };

    // Every settlement path must go through finish so timers and the abort listener are released.
    const finish = (result: Result<ProcessResult>): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimers();
      spec.signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };

    function onAbort(): void {
      killReason = 'abort';
      killProcess('SIGKILL');
      finish(err(sanitizeError(appError('cancelled', 'Process run was aborted'))));
    }

    try {
      child = spawn(spec.command, [...spec.args], {
        cwd: spec.cwd,
        env: envResult.value,
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (cause: unknown) {
      const errno = (cause as NodeJS.ErrnoException).code;
      if (errno === 'ENOENT') {
        finish(
          err(
            sanitizeError(
              appError('unavailable', 'Process executable was not found', undefined, undefined),
            ),
          ),
        );
        return;
      }
      finish(
        err(
          sanitizeError(
            appError(
              'external_failed',
              redactSecrets('Process failed to start'),
              undefined,
              undefined,
            ),
          ),
        ),
      );
      return;
    }

    const spawned = child;
    spawned.on('exit', () => {
      processExited = true;
    });

    const onOutputLimit = (): void => {
      killReason = 'output_limit';
      killProcess('SIGKILL');
      finish(
        err(
          sanitizeError(
            appError('external_failed', 'Process output exceeded the configured limit', {
              reason: 'output_limit_exceeded',
            }),
          ),
        ),
      );
    };

    const appendOutput = (chunk: Buffer, stream: 'stdout' | 'stderr'): void => {
      const nextBytes = chunk.length;
      if (stream === 'stdout') {
        if (stdoutBytes + stderrBytes + nextBytes > maxOutputBytes) {
          onOutputLimit();
          return;
        }
        stdoutBytes += nextBytes;
        stdout += stdoutDecoder.write(chunk);
        return;
      }
      if (stdoutBytes + stderrBytes + nextBytes > maxOutputBytes) {
        onOutputLimit();
        return;
      }
      stderrBytes += nextBytes;
      stderr += stderrDecoder.write(chunk);
    };

    spawned.stdout.on('data', (chunk: Buffer) => {
      appendOutput(chunk, 'stdout');
    });
    spawned.stderr.on('data', (chunk: Buffer) => {
      appendOutput(chunk, 'stderr');
    });

    spawned.stdin.on('error', () => {
      // EPIPE and similar when the child exits before reading stdin
    });

    if (spec.stdin !== undefined) {
      const input = typeof spec.stdin === 'string' ? spec.stdin : Buffer.from(spec.stdin);
      spawned.stdin.write(input);
      spawned.stdin.end();
    } else {
      spawned.stdin.end();
    }

    if (spec.signal !== undefined) {
      spec.signal.addEventListener('abort', onAbort, { once: true });
      if (spec.signal.aborted) {
        onAbort();
        return;
      }
    }

    timeoutHandle = setTimeout(() => {
      killReason = 'timeout';
      killProcess('SIGTERM');
      graceHandle = setTimeout(() => {
        killProcess('SIGKILL');
        if (!settled) {
          finish(
            err(sanitizeError(appError('timeout', 'Process exceeded the configured timeout'))),
          );
        }
      }, PROCESS_SIGKILL_GRACE_MS);
    }, timeoutMs);

    spawned.on('error', (cause: unknown) => {
      const errno = (cause as NodeJS.ErrnoException).code;
      if (errno === 'ENOENT') {
        finish(
          err(
            sanitizeError(
              appError('unavailable', 'Process executable was not found', undefined, undefined),
            ),
          ),
        );
        return;
      }
      finish(
        err(
          sanitizeError(
            appError('external_failed', redactSecrets('Process failed'), undefined, undefined),
          ),
        ),
      );
    });

    spawned.on('close', (code, signal) => {
      if (settled) {
        return;
      }
      stdout += stdoutDecoder.end();
      stderr += stderrDecoder.end();
      const durationMs = Math.max(0, Math.round(performance.now() - startedAt));
      if (killReason === 'abort' || spec.signal?.aborted) {
        finish(err(sanitizeError(appError('cancelled', 'Process run was aborted'))));
        return;
      }
      if (killReason === 'output_limit') {
        finish(
          err(
            sanitizeError(
              appError('external_failed', 'Process output exceeded the configured limit', {
                reason: 'output_limit_exceeded',
              }),
            ),
          ),
        );
        return;
      }
      if (killReason === 'timeout') {
        finish(err(sanitizeError(appError('timeout', 'Process exceeded the configured timeout'))));
        return;
      }
      if (code === null) {
        finish(
          err(
            sanitizeError(
              appError('external_failed', 'Process was terminated by a signal', {
                exitCode: null,
                signal,
                stderrExcerpt: redactSecrets(stderr).slice(0, 4096),
              }),
            ),
          ),
        );
        return;
      }
      const exitCode = code;
      const result: ProcessResult = {
        exitCode,
        stdout,
        stderr,
        durationMs,
      };
      if (exitCode !== 0) {
        const excerpt = redactSecrets(stderr).slice(0, 4096);
        finish(
          err(
            sanitizeError(
              appError('external_failed', 'Process exited with a non-zero status', {
                exitCode,
                stderrExcerpt: excerpt,
              }),
            ),
          ),
        );
        return;
      }
      finish(ok(result));
    });
  });
}

/** Default chosen: thirty-two mebibytes of combined stdout and stderr for one harness turn. */
export const HARNESS_MAX_OUTPUT_BYTES = 33_554_432 as const;

export type StreamingProcessSpec = {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  /** Complete child environment. When omitted the minimal environment is used. */
  readonly env?: Readonly<Record<string, string>>;
  readonly maxOutputBytes?: number;
};

export type StreamingExit = {
  readonly code: number | null;
  readonly signal: string | null;
  readonly outputLimitExceeded: boolean;
};

export type StreamingProcess = {
  /** Complete stdout lines in arrival order; stdout already read survives any exit status. */
  readonly lines: AsyncIterable<string>;
  /** Redacted stderr read so far. */
  stderr(): string;
  kill(signal: NodeJS.Signals): void;
  readonly exit: Promise<StreamingExit>;
};

/**
 * Spawns a child without a shell and exposes its stdout as an async line stream so a turn can be
 * observed and killed while it runs. The caller owns timeouts; output is capped and the child is
 * killed when the cap is exceeded.
 */
export function spawnStreaming(spec: StreamingProcessSpec): Promise<Result<StreamingProcess>> {
  const cwdResult = validateCwd(spec.cwd);
  if (!cwdResult.ok) {
    return Promise.resolve(cwdResult as Result<StreamingProcess>);
  }
  const argsResult = validateArgs(spec.args);
  if (!argsResult.ok) {
    return Promise.resolve(argsResult as Result<StreamingProcess>);
  }
  let env: Readonly<Record<string, string>>;
  if (spec.env === undefined) {
    const minimal = buildMinimalEnv();
    if (!minimal.ok) {
      return Promise.resolve(minimal as Result<StreamingProcess>);
    }
    env = minimal.value;
  } else {
    env = spec.env;
  }
  const maxOutputBytes = spec.maxOutputBytes ?? HARNESS_MAX_OUTPUT_BYTES;
  if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes <= 0) {
    return Promise.resolve(
      err(sanitizeError(appError('validation_failed', 'Process output limit must be positive'))),
    );
  }

  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(spec.command, [...spec.args], {
        cwd: spec.cwd,
        env: { ...env },
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (cause: unknown) {
      resolve(err(startFailure(cause)));
      return;
    }
    const stdout = child.stdout;
    const stderrStream = child.stderr;
    if (stdout === null || stderrStream === null) {
      resolve(err(sanitizeError(appError('external_failed', 'Process streams are unavailable'))));
      return;
    }

    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    const queue: string[] = [];
    let pending = '';
    let linesEnded = false;
    let wake: (() => void) | undefined;
    let stderrText = '';
    let totalBytes = 0;
    let outputLimitExceeded = false;
    let exited = false;

    const notify = (): void => {
      const waiter = wake;
      wake = undefined;
      waiter?.();
    };
    const endLines = (): void => {
      if (linesEnded) {
        return;
      }
      pending += stdoutDecoder.end();
      const rest = pending.replace(/\r$/, '');
      pending = '';
      if (rest.length > 0) {
        queue.push(rest);
      }
      linesEnded = true;
      notify();
    };
    const overLimit = (size: number): boolean => {
      if (outputLimitExceeded) {
        return true;
      }
      totalBytes += size;
      if (totalBytes > maxOutputBytes) {
        outputLimitExceeded = true;
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore kill races
        }
        return true;
      }
      return false;
    };

    stdout.on('data', (chunk: Buffer) => {
      if (overLimit(chunk.length)) {
        return;
      }
      pending += stdoutDecoder.write(chunk);
      const parts = pending.split('\n');
      pending = parts.pop() ?? '';
      for (const part of parts) {
        const line = part.replace(/\r$/, '');
        if (line.length > 0) {
          queue.push(line);
        }
      }
      notify();
    });
    stderrStream.on('data', (chunk: Buffer) => {
      if (overLimit(chunk.length)) {
        return;
      }
      stderrText += stderrDecoder.write(chunk);
    });

    async function* iterate(): AsyncGenerator<string, void, undefined> {
      for (;;) {
        const next = queue.shift();
        if (next !== undefined) {
          yield next;
          continue;
        }
        if (linesEnded) {
          return;
        }
        await new Promise<void>((release) => {
          wake = release;
        });
      }
    }

    const exit = new Promise<StreamingExit>((resolveExit) => {
      child.once('close', (code, signal) => {
        exited = true;
        stderrText += stderrDecoder.end();
        endLines();
        resolveExit({ code, signal, outputLimitExceeded });
      });
    });

    const onSpawnError = (cause: unknown): void => {
      child.removeListener('spawn', onSpawned);
      resolve(err(startFailure(cause)));
    };
    const onSpawned = (): void => {
      child.removeListener('error', onSpawnError);
      child.on('error', () => {
        // late errors such as a failed kill are reported through the exit promise
      });
      resolve(
        ok({
          lines: { [Symbol.asyncIterator]: iterate },
          stderr: (): string => redactSecrets(stderrText),
          kill: (signal: NodeJS.Signals): void => {
            if (exited) {
              return;
            }
            try {
              child.kill(signal);
            } catch {
              // ignore kill races
            }
          },
          exit,
        }),
      );
    };
    child.once('error', onSpawnError);
    child.once('spawn', onSpawned);
  });
}

function startFailure(cause: unknown): AppError {
  const errno = (cause as NodeJS.ErrnoException).code;
  if (errno === 'ENOENT') {
    return sanitizeError(appError('unavailable', 'Process executable was not found'));
  }
  return sanitizeError(appError('external_failed', 'Process failed to start'));
}
