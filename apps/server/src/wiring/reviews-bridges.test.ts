// SPDX-License-Identifier: Apache-2.0
import type { UseCaseContext } from '@ambrosio/app-kit';
import type { BagService, RecordSignalInput, RecordSignalResult } from '@ambrosio/app-blueprints';
import type { BagSignalInput } from '@ambrosio/app-reviews';
import { appError, err, ok, type Result } from '@ambrosio/kernel';
import { describe, expect, it } from 'vitest';

import { TEST_CONTEXT } from './test-support.js';
import {
  BagSignalBridge,
  createReviewsBridges,
  referenceSignalOf,
  type ReviewReferenceSource,
} from './reviews-bridges.js';

const VERDICT: BagSignalInput = {
  kind: 'verdict',
  reviewId: 'review-1',
  findingId: 'finding-1',
  verdict: 'false_positive',
};

type Harness = {
  readonly bridge: BagSignalBridge;
  readonly lookups: { ctx: UseCaseContext; signal: BagSignalInput }[];
  readonly recorded: { ctx: UseCaseContext; input: RecordSignalInput }[];
  readonly warnings: { message: string; fields: unknown }[];
};

function build(
  options: {
    reference?: Result<string | null> | 'throw';
    record?: Result<RecordSignalResult> | 'throw';
  } = {},
): Harness {
  const lookups: Harness['lookups'] = [];
  const recorded: Harness['recorded'] = [];
  const warnings: Harness['warnings'] = [];
  const references: ReviewReferenceSource = {
    referenceFor: (ctx, signal) => {
      lookups.push({ ctx, signal });
      return options.reference === 'throw'
        ? Promise.reject(new Error('crash'))
        : Promise.resolve(options.reference ?? ok('reference-1'));
    },
  };
  const bag: Pick<BagService, 'recordSignal'> = {
    recordSignal: (ctx, input) => {
      recorded.push({ ctx, input });
      if (options.record === 'throw') {
        return Promise.reject(new Error('crash'));
      }
      return Promise.resolve(options.record ?? err(appError('not_found', 'reference not found')));
    },
  };
  const bridge = new BagSignalBridge(TEST_CONTEXT, {
    bag,
    references,
    logger: { warn: (message, fields) => warnings.push({ message, fields }) },
  });
  return { bridge, lookups, recorded, warnings };
}

describe('referenceSignalOf', () => {
  it('counts only a false positive verdict against the reference', () => {
    expect(referenceSignalOf(VERDICT)).toEqual({ kind: 'verdict', falsePositive: true });
    expect(referenceSignalOf({ ...VERDICT, verdict: 'accepted' })).toEqual({
      kind: 'verdict',
      falsePositive: false,
    });
  });

  it('records an instruction or a note as a plain note', () => {
    expect(
      referenceSignalOf({
        kind: 'instruction',
        reviewId: 'review-1',
        instructionId: 'instruction-1',
        classification: 'repo_convention',
      }),
    ).toEqual({ kind: 'note' });
    expect(referenceSignalOf({ kind: 'note', reviewId: 'review-1', body: 'case' })).toEqual({
      kind: 'note',
    });
  });
});

describe('BagSignalBridge', () => {
  it('records one signal on the reference citing the review and never a person', async () => {
    const h = build({ reference: ok('reference-1'), record: err(appError('conflict', 'x')) });

    await h.bridge.record(VERDICT);

    expect(h.lookups).toEqual([{ ctx: TEST_CONTEXT, signal: VERDICT }]);
    expect(h.recorded).toEqual([
      {
        ctx: TEST_CONTEXT,
        input: {
          referenceId: 'reference-1',
          ref: 'review:review-1',
          signal: { kind: 'verdict', falsePositive: true },
        },
      },
    ]);
    expect(JSON.stringify(h.recorded[0]?.input)).not.toContain('tester');
  });

  it('records nothing when the review cites no reference', async () => {
    const h = build({ reference: ok(null) });

    await h.bridge.record(VERDICT);

    expect(h.recorded).toEqual([]);
    expect(h.warnings).toEqual([]);
  });

  it('logs a failed lookup, a refused signal and a thrown failure without failing the caller', async () => {
    const lookupFailed = build({ reference: err(appError('unavailable', 'down')) });
    const refused = build({ record: err(appError('forbidden', 'no')) });
    const lookupThrew = build({ reference: 'throw' });
    const recordThrew = build({ record: 'throw' });

    await lookupFailed.bridge.record(VERDICT);
    await refused.bridge.record(VERDICT);
    await lookupThrew.bridge.record(VERDICT);
    await recordThrew.bridge.record(VERDICT);

    expect(lookupFailed.recorded).toEqual([]);
    expect(lookupFailed.warnings).toEqual([
      {
        message: 'a review signal could not be recorded on the bag',
        fields: { kind: 'verdict', code: 'unavailable' },
      },
    ]);
    expect(refused.warnings[0]?.fields).toEqual({ kind: 'verdict', code: 'forbidden' });
    expect(lookupThrew.warnings[0]?.fields).toEqual({ kind: 'verdict', code: 'external_failed' });
    expect(recordThrew.warnings[0]?.fields).toEqual({ kind: 'verdict', code: 'external_failed' });
  });
});

describe('createReviewsBridges', () => {
  it('builds the bag signal port', () => {
    const h = build();
    const bridges = createReviewsBridges({
      ctx: TEST_CONTEXT,
      bag: { recordSignal: () => Promise.resolve(err(appError('not_found', 'none'))) },
      references: { referenceFor: () => Promise.resolve(ok(null)) },
      logger: { warn: () => undefined },
    });

    expect(Object.keys(bridges)).toEqual(['bagSignals']);
    expect(h.bridge).toBeInstanceOf(BagSignalBridge);
  });
});
