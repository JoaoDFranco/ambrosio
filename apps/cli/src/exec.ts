// SPDX-License-Identifier: Apache-2.0
/**
 * Child-process runner for the CLI: argument arrays, output caps, and optional stdin files.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { createReadStream } from 'node:fs';
import path from 'node:path';

import { StringDecoder } from 'node:string_decoder';

import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';
import { FORBIDDEN_CLI_FLAGS } from '@ambrosio/schemas';

import type { ExecFn, ExecOutput, ExecRequest } from './context.js';

const CLI_EXEC_MARKER = Symbol('ambrosio-cli-exec');

type MarkedExecFn = ExecFn & { readonly __ambrosioCliExec?: typeof CLI_EXEC_MARKER };

/** Tags an ExecFn as capable of streaming `stdinFilePath` into the child process. */
export function markExecStdinCapable(exec: ExecFn): ExecFn {
  const marked = exec as MarkedExecFn & { __ambrosioCliExec?: typeof CLI_EXEC_MARKER };
  marked.__ambrosioCliExec = CLI_EXEC_MARKER;
  return marked;
}

/** Reports whether the exec implementation honours `ExecRequest.stdinFilePath`. */
export function execSupportsStdinFile(exec: ExecFn): boolean {
  return (exec as MarkedExecFn).__ambrosioCliExec === CLI_EXEC_MARKER;
}

function isForbiddenArgument(arg: string): boolean {
  for (const flag of FORBIDDEN_CLI_FLAGS) {
    if (arg === flag || arg.startsWith(flag)) {
      return true;
    }
  }
  return false;
}

function validateRequest(req: ExecRequest): Result<void, AppError> {
  if (req.stdinFilePath !== undefined && req.stdinFileDescriptor !== undefined) {
    return err(
      appError('validation_failed', 'Process stdin must use either a file path or a descriptor'),
    );
  }
  if (req.cwd.trim() === '' || !path.isAbsolute(req.cwd)) {
    return err(appError('validation_failed', 'Process working directory must be an absolute path'));
  }
  if (!Number.isSafeInteger(req.timeoutMs) || req.timeoutMs <= 0) {
    return err(appError('validation_failed', 'Process timeout must be a positive integer'));
  }
  if (!Number.isSafeInteger(req.maxBufferBytes) || req.maxBufferBytes <= 0) {
    return err(appError('validation_failed', 'Process output limit must be a positive integer'));
  }
  for (const arg of req.args) {
    if (isForbiddenArgument(arg)) {
      return err(appError('forbidden', 'Process arguments include a forbidden flag'));
    }
  }
  return ok(undefined);
}

/** Returns the production child-process runner (argument arrays, capped output, optional stdin file). */
export function createCliExec(): ExecFn {
  return markExecStdinCapable((req) => runCliExec(req));
}

/** Spawns a child process for one exec request. */
export function runCliExec(req: ExecRequest): Promise<Result<ExecOutput, AppError>> {
  const validated = validateRequest(req);
  if (!validated.ok) {
    return Promise.resolve(validated);
  }
  return new Promise((resolve) => {
    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let child: ChildProcess | undefined;
    const timeoutHandles: ReturnType<typeof setTimeout>[] = [];

    const killChild = (signal: NodeJS.Signals): void => {
      try {
        child?.kill(signal);
      } catch {
        // The child may already have exited.
      }
    };

    const finish = (result: Result<ExecOutput, AppError>): void => {
      if (settled) {
        return;
      }
      settled = true;
      for (const handle of timeoutHandles) {
        clearTimeout(handle);
      }
      resolve(result);
    };

    const onOutputLimit = (): void => {
      killChild('SIGKILL');
      finish(err(appError('external_failed', 'Process output exceeded the configured limit')));
    };

    const appendOutput = (chunk: Buffer, stream: 'stdout' | 'stderr'): void => {
      const next = chunk.length;
      if (stdoutBytes + stderrBytes + next > req.maxBufferBytes) {
        onOutputLimit();
        return;
      }
      if (stream === 'stdout') {
        stdoutBytes += next;
        stdout += stdoutDecoder.write(chunk);
        return;
      }
      stderrBytes += next;
      stderr += stderrDecoder.write(chunk);
    };

    const stdinFd = req.stdinFileDescriptor;
    const useStdinFd = stdinFd !== undefined;
    try {
      child = spawn(req.command, [...req.args], {
        cwd: req.cwd,
        env: req.env ?? {},
        shell: false,
        stdio: useStdinFd ? [stdinFd, 'pipe', 'pipe'] : ['pipe', 'pipe', 'pipe'],
      });
    } catch (cause: unknown) {
      const errno =
        typeof cause === 'object' && cause !== null && 'code' in cause
          ? (cause as NodeJS.ErrnoException).code
          : undefined;
      if (errno === 'ENOENT') {
        finish(err(appError('unavailable', 'Process executable was not found')));
        return;
      }
      finish(
        err(
          appError(
            'external_failed',
            cause instanceof Error ? cause.message : 'Process failed to start',
          ),
        ),
      );
      return;
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      appendOutput(chunk, 'stdout');
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      appendOutput(chunk, 'stderr');
    });
    child.stdin?.on('error', () => {
      // Ignore EPIPE when the child closes stdin early.
    });

    const pipeStdin = (): void => {
      if (useStdinFd) {
        child?.stdin?.end();
        return;
      }
      if (req.stdinFilePath === undefined) {
        child?.stdin?.end();
        return;
      }
      const stream = createReadStream(req.stdinFilePath);
      stream.on('error', (cause: unknown) => {
        killChild('SIGTERM');
        killChild('SIGKILL');
        finish(
          err(
            appError(
              'external_failed',
              cause instanceof Error ? cause.message : 'Failed to read stdin file',
            ),
          ),
        );
      });
      stream.on('end', () => {
        child?.stdin?.end();
      });
      const stdin = child.stdin;
      if (stdin === null) {
        finish(err(appError('external_failed', 'Child process has no stdin stream')));
        return;
      }
      stream.pipe(stdin);
    };
    pipeStdin();

    timeoutHandles.push(
      setTimeout(() => {
        timedOut = true;
        killChild('SIGTERM');
        timeoutHandles.push(
          setTimeout(() => {
            killChild('SIGKILL');
            if (!settled) {
              finish(err(appError('timeout', 'Process exceeded the configured timeout')));
            }
          }, 5_000),
        );
      }, req.timeoutMs),
    );

    child.on('error', (cause: Error) => {
      const errno = (cause as NodeJS.ErrnoException).code;
      if (errno === 'ENOENT') {
        finish(err(appError('unavailable', 'Process executable was not found')));
        return;
      }
      finish(
        err(appError('external_failed', cause instanceof Error ? cause.message : 'Process failed')),
      );
    });

    child.on('close', (code: number | null) => {
      if (settled) {
        return;
      }
      stdout += stdoutDecoder.end();
      stderr += stderrDecoder.end();
      if (timedOut) {
        finish(err(appError('timeout', 'Process exceeded the configured timeout')));
        return;
      }
      finish(
        ok({
          exitCode: code ?? 1,
          stdout,
          stderr,
        }),
      );
    });
  });
}
