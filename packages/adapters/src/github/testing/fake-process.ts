// SPDX-License-Identifier: Apache-2.0
// Deterministic process runner for gh adapter tests: records every spec and answers from a script.

import { appError, err, ok, type Result } from '@ambrosio/kernel';

import type { ProcessResult, ProcessSpec } from '../../system/process.js';

export type FakeReply = Result<ProcessResult>;

export type FakeProcess = {
  readonly calls: ProcessSpec[];
  readonly run: (spec: ProcessSpec) => Promise<Result<ProcessResult>>;
};

export function stdoutReply(stdout: string, stderr = ''): FakeReply {
  return ok({ exitCode: 0, stdout, stderr, durationMs: 1 });
}

export function exitReply(exitCode: number, stderr: string): FakeReply {
  return err(
    appError('external_failed', 'Process exited with a non-zero status', {
      exitCode,
      stderrExcerpt: stderr,
    }),
  );
}

export function timeoutReply(): FakeReply {
  return err(appError('timeout', 'Process exceeded the configured timeout'));
}

/** Answers each call with `script(spec, index)`; throws when a call has no scripted reply. */
export function createFakeProcess(
  script: (spec: ProcessSpec, index: number) => FakeReply | undefined,
): FakeProcess {
  const calls: ProcessSpec[] = [];
  return {
    calls,
    run: (spec) => {
      const index = calls.length;
      calls.push(spec);
      const reply = script(spec, index);
      if (reply === undefined) {
        throw new Error(`unscripted process call ${index}: ${spec.args.join(' ')}`);
      }
      return Promise.resolve(reply);
    },
  };
}
