// SPDX-License-Identifier: Apache-2.0
// Cursor SDK runner behind a narrow facade; without a facade composition keeps the CLI adapter.

import path from 'node:path';

import { appError, err, type Result } from '@ambrosio/kernel';

export type CursorSdkRunInput = {
  readonly prompt: string;
  readonly model: string;
  readonly cwd: string;
  readonly timeoutSec: number;
};

export type CursorSdkRunOutput = {
  readonly text: string;
  readonly costUsd: number | null;
};

// SPIKE(POC-11): the SDK entry point and its streaming and cost reporting are unverified
export interface CursorSdkFacade {
  run(input: CursorSdkRunInput, signal: AbortSignal): Promise<Result<CursorSdkRunOutput>>;
}

export interface CursorSdkRunner {
  run(input: CursorSdkRunInput, signal: AbortSignal): Promise<Result<CursorSdkRunOutput>>;
}

export function createCursorSdkRunner(facade?: CursorSdkFacade): CursorSdkRunner {
  return {
    run(input: CursorSdkRunInput, signal: AbortSignal): Promise<Result<CursorSdkRunOutput>> {
      if (facade === undefined) {
        return Promise.resolve(
          err(appError('unsupported', 'The Cursor SDK runner is not available in this build')),
        );
      }
      if (!path.isAbsolute(input.cwd) || input.prompt.length === 0) {
        return Promise.resolve(
          err(appError('validation_failed', 'The SDK run needs a prompt and an absolute cwd')),
        );
      }
      return facade.run(input, signal);
    },
  };
}
