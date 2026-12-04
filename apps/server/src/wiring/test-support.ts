// SPDX-License-Identifier: Apache-2.0
// Fakes shared by the bridge tests: a recording model router and builders for its results.

import type { UseCaseContext } from '@ambrosio/app-kit';
import type { BatchJob, BatchResult, ModelRouterService } from '@ambrosio/app-platform';
import { err, ok, type AppError, type Result } from '@ambrosio/kernel';

export const TEST_CONTEXT: UseCaseContext = {
  actor: 'user:tester',
  workspaceId: 'workspace-1',
  requestId: 'request-1',
};

export function batchResult(overrides: Partial<BatchResult> = {}): BatchResult {
  return {
    output: {},
    provider: 'local',
    tier: 'L1',
    model: 'test-model',
    inputHash: 'input-hash',
    tokens: 0,
    cost: 0,
    cacheHit: false,
    latencyMs: 12,
    ...overrides,
  };
}

export type RouterCall = { readonly ctx: UseCaseContext; readonly job: BatchJob };

/** Records every router call and answers with the configured result or throws the configured cause. */
export class FakeRouter implements Pick<ModelRouterService, 'run'> {
  readonly calls: RouterCall[] = [];
  private reply: () => Promise<Result<BatchResult>>;

  constructor(initial: BatchResult = batchResult()) {
    this.reply = () => Promise.resolve(ok(initial));
  }

  answerWith(result: BatchResult): void {
    this.reply = () => Promise.resolve(ok(result));
  }

  failWith(error: AppError): void {
    this.reply = () => Promise.resolve(err(error));
  }

  throwWith(cause: unknown): void {
    this.reply = () => Promise.reject(cause instanceof Error ? cause : new Error('router failed'));
  }

  run(ctx: UseCaseContext, job: BatchJob): Promise<Result<BatchResult>> {
    this.calls.push({ ctx, job });
    return this.reply();
  }
}
