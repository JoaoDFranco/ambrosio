// SPDX-License-Identifier: Apache-2.0
// Bridge of the reviews context to the bag: what reviewers decide about findings and fixer
// instructions becomes a signal on the knowledge reference they concern.

import type { UseCaseContext } from '@ambrosio/app-kit';
import type { BagService } from '@ambrosio/app-blueprints';
import type { Logger } from '@ambrosio/app-kit';
import type { BagSignalInput, BagSignals } from '@ambrosio/app-reviews';
import type { ReferenceSignal } from '@ambrosio/domain-blueprints';
import type { Result } from '@ambrosio/kernel';

import { callProvider } from './bridge-call.js';

/**
 * Finds the bag reference a review signal is about, or null when the review cites none. The
 * answer comes from the references the review's findings were built on.
 */
export interface ReviewReferenceSource {
  referenceFor(ctx: UseCaseContext, signal: BagSignalInput): Promise<Result<string | null>>;
}

export type BagSignalBridgeDeps = {
  readonly bag: Pick<BagService, 'recordSignal'>;
  readonly references: ReviewReferenceSource;
  readonly logger: Pick<Logger, 'warn'>;
};

/** The signal a review event stands for; a false positive verdict is the only one that counts against a reference. */
export function referenceSignalOf(signal: BagSignalInput): ReferenceSignal {
  switch (signal.kind) {
    case 'verdict':
      return { kind: 'verdict', falsePositive: signal.verdict === 'false_positive' };
    case 'instruction':
    case 'note':
      return { kind: 'note' };
  }
}

/**
 * Records review signals on the bag under one workspace context. A signal is a side effect of a
 * review step, so a failure is logged and never fails the review. The signal cites the review
 * and nothing about the person who decided.
 */
export class BagSignalBridge implements BagSignals {
  private readonly ctx: UseCaseContext;
  private readonly deps: BagSignalBridgeDeps;

  constructor(ctx: UseCaseContext, deps: BagSignalBridgeDeps) {
    this.ctx = ctx;
    this.deps = deps;
  }

  async record(signal: BagSignalInput): Promise<void> {
    const reference = await callProvider('the review reference lookup', () =>
      this.deps.references.referenceFor(this.ctx, signal),
    );
    if (!reference.ok) {
      this.warn(signal, reference.error.code);
      return;
    }
    if (reference.value === null) {
      return;
    }
    const referenceId = reference.value;
    const recorded = await callProvider('the bag signal', () =>
      this.deps.bag.recordSignal(this.ctx, {
        referenceId,
        ref: `review:${signal.reviewId}`,
        signal: referenceSignalOf(signal),
      }),
    );
    if (!recorded.ok) {
      this.warn(signal, recorded.error.code);
    }
  }

  private warn(signal: BagSignalInput, code: string): void {
    this.deps.logger.warn('a review signal could not be recorded on the bag', {
      kind: signal.kind,
      code,
    });
  }
}

export type ReviewsBridgeDeps = BagSignalBridgeDeps & { readonly ctx: UseCaseContext };

export type ReviewsBridges = {
  readonly bagSignals: BagSignals;
};

export function createReviewsBridges(deps: ReviewsBridgeDeps): ReviewsBridges {
  return { bagSignals: new BagSignalBridge(deps.ctx, deps) };
}
