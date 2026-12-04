// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';

import { DIGEST_SECTION_KEYS } from '../messages/digest';
import {
  DigestListResponse,
  LEARNING_ROUTES,
  ListDigestsQuery,
  MetricsResponse,
  ReviewLearningCardRequest,
} from './learning';

describe('learning API schemas', () => {
  it('registers ten learning module routes', () => {
    expect(LEARNING_ROUTES).toHaveLength(10);
  });

  it('ListDigestsQuery requires kind overnight, daily or weekly', () => {
    expect(Value.Check(ListDigestsQuery, { kind: 'daily', limit: 50 })).toBe(true);
    expect(Value.Check(ListDigestsQuery, { kind: 'monthly' })).toBe(false);
    expect(Value.Check(ListDigestsQuery, { kind: 'daily', extra: true })).toBe(false);
  });

  it('ReviewLearningCardRequest accepts FSRS self-ratings only', () => {
    expect(Value.Check(ReviewLearningCardRequest, { rating: 'good' })).toBe(true);
    expect(Value.Check(ReviewLearningCardRequest, { rating: 'perfect' })).toBe(false);
  });

  it('MetricsResponse exposes aggregate learning metrics without person breakdown fields', () => {
    expect(
      Value.Check(MetricsResponse, {
        definitionOfReadyFirstTryShare: 0.5,
        reviewRoundsPerPr: 1.2,
        findingAcceptanceShare: 0.4,
        falsePositiveRatePerLens: { correctness: 0.1 },
        claimsWithReferencesShare: 0.9,
        unitProposalAcceptanceRate: 0.7,
        staleUnitCount: 2,
        knowledgeGapsOpened: 3,
        knowledgeGapsClosed: 1,
      }),
    ).toBe(true);
    expect(
      Value.Check(MetricsResponse, {
        definitionOfReadyFirstTryShare: 0.5,
        reviewRoundsPerPr: 1.2,
        findingAcceptanceShare: 0.4,
        falsePositiveRatePerLens: { correctness: 0.1 },
        claimsWithReferencesShare: 0.9,
        unitProposalAcceptanceRate: 0.7,
        staleUnitCount: 2,
        knowledgeGapsOpened: 3,
        knowledgeGapsClosed: 1,
        colleagueScores: { alice: 0.2 },
      }),
    ).toBe(false);
    expect(
      Value.Check(MetricsResponse, {
        definitionOfReadyFirstTryShare: 0.5,
        reviewRoundsPerPr: 1.2,
        findingAcceptanceShare: 0.4,
        falsePositiveRatePerLens: { 'not-a-lens': 0.1 },
        claimsWithReferencesShare: 0.9,
        unitProposalAcceptanceRate: 0.7,
        staleUnitCount: 2,
        knowledgeGapsOpened: 3,
        knowledgeGapsClosed: 1,
      }),
    ).toBe(false);
  });

  it('DIGEST_SECTION_KEYS lists overnight, daily and weekly sections in digest order', () => {
    expect(DIGEST_SECTION_KEYS.overnight).toEqual([
      'dreamCycleResults',
      'codeDrift',
      'conflictsAwaitingMe',
      'preparationForToday',
      'overnightCost',
    ]);
    expect(DIGEST_SECTION_KEYS.daily).toHaveLength(7);
    expect(DIGEST_SECTION_KEYS.weekly).toHaveLength(9);
    expect(DIGEST_SECTION_KEYS.daily[0]).toBe('mergedPrsInWatchedAreas');
  });

  it('DigestListResponse rejects section keys from another digest kind', () => {
    expect(
      Value.Check(DigestListResponse, {
        items: [
          {
            id: '018f1234-5678-7890-abcd-ef1234567890',
            kind: 'daily',
            period: '2026-03-28',
            sections: [
              {
                key: 'mergedPrsInWatchedAreas',
                items: [{ ref: 'pr:1', summary: 'Merged' }],
              },
            ],
            createdAt: '2026-03-28T12:00:00Z',
          },
        ],
        nextCursor: null,
      }),
    ).toBe(true);
    expect(
      Value.Check(DigestListResponse, {
        items: [
          {
            id: '018f1234-5678-7890-abcd-ef1234567890',
            kind: 'daily',
            period: '2026-03-28',
            sections: [
              {
                key: 'dreamCycleResults',
                items: [{ ref: 'dream:1', summary: 'Overnight only' }],
              },
            ],
            createdAt: '2026-03-28T12:00:00Z',
          },
        ],
        nextCursor: null,
      }),
    ).toBe(false);
  });
});
