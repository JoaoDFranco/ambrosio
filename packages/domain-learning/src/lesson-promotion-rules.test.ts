// SPDX-License-Identifier: Apache-2.0
import type { LessonCandidateV2 } from '@ambrosio/schemas';
import { describe, expect, it } from 'vitest';

import {
  addObservation,
  archiveIfExpired,
  extractRunCorrectionProposals,
  isPromotionEligible,
} from './lesson-promotion-rules';

const itemOne = '018f1234-5678-7890-abcd-ef1234567801';
const itemTwo = '018f1234-5678-7890-abcd-ef1234567802';

function candidate(overrides: Partial<LessonCandidateV2> = {}): LessonCandidateV2 {
  return {
    id: '018f1234-5678-7890-abcd-ef1234567800',
    trigger: 'a query fails on a missing partition filter',
    action: 'add the partition filter',
    observedOutcome: 'the query passes',
    limits: null,
    signalType: 'test',
    authorityClass: 'synthetic',
    workItemIds: [],
    positiveWorkItemIds: [],
    episodeIds: [],
    fromRetry: false,
    passedHeldOutEval: false,
    status: 'open',
    createdAt: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

describe('lesson promotion eligibility', () => {
  it('stays ineligible after five observations of one work item', () => {
    let current = candidate();
    for (let index = 0; index < 5; index += 1) {
      current = addObservation(current, {
        workItemId: itemOne,
        positive: true,
        fromRetry: index > 0,
      });
    }
    expect(current.workItemIds).toEqual([itemOne]);
    expect(current.positiveWorkItemIds).toEqual([itemOne]);
    expect(current.fromRetry).toBe(true);
    expect(isPromotionEligible(current)).toBe(false);
  });

  it('becomes eligible when a second work item is positive', () => {
    let current = addObservation(candidate(), {
      workItemId: itemOne,
      positive: true,
      fromRetry: false,
    });
    current = addObservation(current, { workItemId: itemTwo, positive: true, fromRetry: false });
    expect(isPromotionEligible(current)).toBe(true);
  });

  it('does not count a negative observation as positive evidence', () => {
    let current = addObservation(candidate(), {
      workItemId: itemOne,
      positive: true,
      fromRetry: false,
    });
    current = addObservation(current, { workItemId: itemTwo, positive: false, fromRetry: false });
    expect(current.workItemIds).toEqual([itemOne, itemTwo]);
    expect(isPromotionEligible(current)).toBe(false);
  });

  it('is eligible after passing a held-out evaluation', () => {
    expect(isPromotionEligible(candidate({ passedHeldOutEval: true }))).toBe(true);
  });

  it('is not eligible when the candidate is archived', () => {
    const archived = candidate({
      status: 'archived',
      positiveWorkItemIds: [itemOne, itemTwo],
    });
    expect(isPromotionEligible(archived)).toBe(false);
  });
});

describe('archiveIfExpired', () => {
  const base = candidate({ workItemIds: [itemOne], positiveWorkItemIds: [itemOne] });

  it('archives an unpromoted candidate after 91 days and keeps its counts', () => {
    const archived = archiveIfExpired(base, new Date('2026-04-02T00:00:00Z'));
    expect(archived.status).toBe('archived');
    expect(archived.workItemIds).toEqual([itemOne]);
    expect(archived.positiveWorkItemIds).toEqual([itemOne]);
  });

  it('keeps a candidate open inside the window and leaves promoted candidates alone', () => {
    expect(archiveIfExpired(base, new Date('2026-03-01T00:00:00Z')).status).toBe('open');
    const promoted = candidate({ status: 'promoted' });
    expect(archiveIfExpired(promoted, new Date('2027-01-01T00:00:00Z')).status).toBe('promoted');
  });

  it('archives when createdAt cannot be parsed', () => {
    const broken = candidate({ createdAt: 'not-a-date' });
    expect(archiveIfExpired(broken, new Date('2026-01-01T00:00:00Z')).status).toBe('archived');
  });
});

describe('extractRunCorrectionProposals', () => {
  it('turns a failed query and an independently checked fix into a query example and a pitfall', () => {
    const proposals = extractRunCorrectionProposals({
      runId: 'run-1',
      workItemId: 'item-1',
      steps: [
        {
          query: 'select * from t',
          outcome: 'failed',
          independentCheck: false,
          reason: 'no filter',
        },
        { query: 'select * from t where d = 1', outcome: 'passed', independentCheck: true },
      ],
    });
    expect(proposals.map((proposal) => proposal.kind)).toEqual(['query-example', 'pitfall']);
    for (const proposal of proposals) {
      expect(proposal).toMatchObject({
        runId: 'run-1',
        workItemId: 'item-1',
        failedQuery: 'select * from t',
        correctedQuery: 'select * from t where d = 1',
        requiresReview: true,
      });
      expect(Object.keys(proposal)).not.toContain('author');
    }
  });

  it('proposes nothing when the passing revision was not independently checked', () => {
    expect(
      extractRunCorrectionProposals({
        runId: 'run-1',
        workItemId: 'item-1',
        steps: [
          { query: 'a', outcome: 'rejected', independentCheck: false },
          { query: 'b', outcome: 'passed', independentCheck: false },
        ],
      }),
    ).toEqual([]);
  });
});
