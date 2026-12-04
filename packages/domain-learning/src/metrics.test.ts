// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { REVIEW_DIMENSIONS } from '@ambrosio/schemas';

import { computeLearningMetrics, LEARNING_METRIC_KEYS, type LearningMetricCounts } from './metrics';

describe('computeLearningMetrics ratios', () => {
  it('computes each local learning metric from counts with exact expected values', () => {
    const counts = {
      dorPassedFirstTry: 3,
      dorTotalTickets: 4,
      totalReviewRounds: 10,
      pullRequestCount: 4,
      aiFindingsAccepted: 2,
      aiFindingsWithVerdict: 5,
      findingsByLens: {
        correctness: { falsePositiveDismissed: 1, findingsWithVerdict: 4 },
        'docs-sync': { falsePositiveDismissed: 0, findingsWithVerdict: 2 },
      },
      claimsWithReferences: 7,
      claimsTotal: 10,
      unitProposalsAccepted: 3,
      unitProposalsDecided: 4,
      staleUnitCount: 6,
      knowledgeGapsOpened: 2,
      knowledgeGapsClosed: 1,
    };

    const result = computeLearningMetrics(counts);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.dor_first_try_share).toBe(0.75);
    expect(result.value.review_rounds_per_pr).toBe(2.5);
    expect(result.value.ai_finding_acceptance_share).toBe(0.4);
    expect(result.value.claims_with_references_share).toBe(0.7);
    expect(result.value.unit_proposal_acceptance_rate).toBe(0.75);
    expect(result.value.stale_unit_count).toBe(6);
    expect(result.value.knowledge_gaps_opened).toBe(2);
    expect(result.value.knowledge_gaps_closed).toBe(1);
    expect(result.value.false_positive_rate_per_lens.correctness).toBe(0.25);
    expect(result.value.false_positive_rate_per_lens['docs-sync']).toBe(0);
    expect(LEARNING_METRIC_KEYS).toHaveLength(9);
  });
});

describe('computeLearningMetrics validation', () => {
  it('returns null for ratio metrics when the denominator is zero', () => {
    const result = computeLearningMetrics({
      dorPassedFirstTry: 0,
      dorTotalTickets: 0,
      totalReviewRounds: 0,
      pullRequestCount: 0,
      aiFindingsAccepted: 0,
      aiFindingsWithVerdict: 0,
      findingsByLens: {},
      claimsWithReferences: 0,
      claimsTotal: 0,
      unitProposalsAccepted: 0,
      unitProposalsDecided: 0,
      staleUnitCount: 0,
      knowledgeGapsOpened: 0,
      knowledgeGapsClosed: 0,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.dor_first_try_share).toBeNull();
      expect(result.value.review_rounds_per_pr).toBeNull();
    }
  });

  it('returns validation_failed for negative counts', () => {
    const result = computeLearningMetrics({
      dorPassedFirstTry: -1,
      dorTotalTickets: 1,
      totalReviewRounds: 1,
      pullRequestCount: 1,
      aiFindingsAccepted: 0,
      aiFindingsWithVerdict: 1,
      findingsByLens: {},
      claimsWithReferences: 0,
      claimsTotal: 1,
      unitProposalsAccepted: 0,
      unitProposalsDecided: 1,
      staleUnitCount: 0,
      knowledgeGapsOpened: 0,
      knowledgeGapsClosed: 0,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('validation_failed');
    }
  });

  it('returns validation_failed when dor passed count exceeds dor total', () => {
    const result = computeLearningMetrics({
      dorPassedFirstTry: 5,
      dorTotalTickets: 4,
      totalReviewRounds: 1,
      pullRequestCount: 1,
      aiFindingsAccepted: 0,
      aiFindingsWithVerdict: 1,
      findingsByLens: {},
      claimsWithReferences: 0,
      claimsTotal: 1,
      unitProposalsAccepted: 0,
      unitProposalsDecided: 1,
      staleUnitCount: 0,
      knowledgeGapsOpened: 0,
      knowledgeGapsClosed: 0,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('validation_failed');
    }
  });

  it('returns validation_failed for unknown findingsByLens keys', () => {
    const result = computeLearningMetrics({
      dorPassedFirstTry: 1,
      dorTotalTickets: 1,
      totalReviewRounds: 1,
      pullRequestCount: 1,
      aiFindingsAccepted: 0,
      aiFindingsWithVerdict: 1,
      findingsByLens: {
        'not-a-dimension': { falsePositiveDismissed: 0, findingsWithVerdict: 1 },
      } as LearningMetricCounts['findingsByLens'],
      claimsWithReferences: 0,
      claimsTotal: 1,
      unitProposalsAccepted: 0,
      unitProposalsDecided: 1,
      staleUnitCount: 0,
      knowledgeGapsOpened: 0,
      knowledgeGapsClosed: 0,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('validation_failed');
    }
  });
});

describe('computeLearningMetrics count shapes', () => {
  const validCounts: LearningMetricCounts = {
    dorPassedFirstTry: 1,
    dorTotalTickets: 1,
    totalReviewRounds: 1,
    pullRequestCount: 1,
    aiFindingsAccepted: 0,
    aiFindingsWithVerdict: 1,
    findingsByLens: {},
    claimsWithReferences: 0,
    claimsTotal: 1,
    unitProposalsAccepted: 0,
    unitProposalsDecided: 1,
    staleUnitCount: 0,
    knowledgeGapsOpened: 0,
    knowledgeGapsClosed: 0,
  };

  it('returns validation_failed for a fractional scalar count', () => {
    const result = computeLearningMetrics({ ...validCounts, staleUnitCount: 1.5 });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('validation_failed');
    }
  });

  it('returns validation_failed for a fractional lens count', () => {
    const result = computeLearningMetrics({
      ...validCounts,
      findingsByLens: { correctness: { falsePositiveDismissed: 0.5, findingsWithVerdict: 2 } },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('validation_failed');
    }
  });

  it('returns validation_failed for a negative lens count', () => {
    const result = computeLearningMetrics({
      ...validCounts,
      findingsByLens: { correctness: { falsePositiveDismissed: 0, findingsWithVerdict: -1 } },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('validation_failed');
    }
  });
});

describe('false positive rate keys', () => {
  it('keys false-positive rates by review dimension only', () => {
    const result = computeLearningMetrics({
      dorPassedFirstTry: 1,
      dorTotalTickets: 1,
      totalReviewRounds: 1,
      pullRequestCount: 1,
      aiFindingsAccepted: 1,
      aiFindingsWithVerdict: 1,
      findingsByLens: {
        'security-privacy': { falsePositiveDismissed: 1, findingsWithVerdict: 2 },
      },
      claimsWithReferences: 1,
      claimsTotal: 1,
      unitProposalsAccepted: 1,
      unitProposalsDecided: 1,
      staleUnitCount: 0,
      knowledgeGapsOpened: 0,
      knowledgeGapsClosed: 0,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      const keys = Object.keys(result.value.false_positive_rate_per_lens);
      expect(keys).toEqual(['security-privacy']);
      for (const key of keys) {
        expect(REVIEW_DIMENSIONS).toContain(key);
      }
      expect(result.value.false_positive_rate_per_lens['security-privacy']).toBe(0.5);
    }
  });
});
