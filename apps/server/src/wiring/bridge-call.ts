// SPDX-License-Identifier: Apache-2.0
// Shared helpers of the cross-context bridges: a guard that turns a thrown provider failure into
// an `external_failed` result and the job description every router-backed bridge sends.

import type { UseCaseContext } from '@ambrosio/app-kit';
import type { RetrievalQuery } from '@ambrosio/app-knowledge';
import type { BatchJob, BatchResult } from '@ambrosio/app-platform';
import { appError, err, type Result } from '@ambrosio/kernel';
import type { Classification } from '@ambrosio/schemas';

/**
 * Awaits one provider call. A `Result` comes back unchanged; an exception becomes an
 * `external_failed` error that keeps the exception as its cause.
 */
export async function callProvider<T>(
  operation: string,
  call: () => Promise<Result<T>>,
): Promise<Result<T>> {
  try {
    return await call();
  } catch (cause) {
    return err(
      appError('external_failed', `${operation} failed unexpectedly`, { operation }, cause),
    );
  }
}

/** The workspace context and data limits a router-backed bridge runs its jobs under. */
export type RouterScope = {
  readonly ctx: UseCaseContext;
  readonly budgetWindow: string;
  readonly containsCode: boolean;
};

/** A router scope for jobs whose content has one known classification ceiling. */
export type ClassifiedRouterScope = RouterScope & { readonly classification: Classification };

/** Builds a background-lane job; the router decides the tier, provider and model. */
export function backgroundJob(
  scope: RouterScope,
  job: {
    readonly jobType: string;
    readonly input: unknown;
    readonly classification: Classification;
    readonly params?: Record<string, unknown>;
  },
): BatchJob {
  return {
    lane: 'background',
    jobType: job.jobType,
    input: job.input,
    classification: job.classification,
    containsCode: scope.containsCode,
    budgetWindow: scope.budgetWindow,
    ...(job.params === undefined ? {} : { params: job.params }),
  };
}

/** Tokens paid to a remote provider: local and decision-only work costs none. */
export function remoteTokensOf(result: Pick<BatchResult, 'provider' | 'tokens'>): number {
  switch (result.provider) {
    case 'cursor':
    case 'api':
      return result.tokens;
    case 'local':
    case 'decision':
      return 0;
  }
}

/** The part of a retrieval hit the bridges read. */
export type RetrievedUnit = {
  readonly unitKey: string;
  readonly rev: number;
  readonly statement: string;
  readonly scoreTrace: { readonly fusedScore: number };
};

/** Retrieval as the bridges use it: the knowledge retrieval service satisfies it directly. */
export interface RetrievalReader {
  retrieve(
    ctx: UseCaseContext,
    query: RetrievalQuery,
  ): Promise<Result<{ readonly hits: readonly RetrievedUnit[] }>>;
}
