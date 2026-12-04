// SPDX-License-Identifier: Apache-2.0
import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import {
  InMemoryUnitOfWork,
  RecordingEventSink,
  StaticSettings,
  StaticToggles,
  newRecordingLogger,
} from '@ambrosio/app-kit/testing';
import { REVIEW_DIMENSIONS } from '@ambrosio/schemas';
import { describe, expect, it } from 'vitest';

import type { LearningPorts } from './ports/learning';
import { MetricsService } from './metrics';
import {
  FakeLearningSources,
  FakeModelJobs,
  InMemoryLearningRepository,
  RecordingProposalSink,
} from './testing/learning-fakes';

const ctx: UseCaseContext = {
  actor: 'test.actor',
  workspaceId: '22222222-2222-4222-8222-222222222222',
  requestId: '33333333-3333-4333-8333-333333333333',
};

function buildDeps(): AppDeps {
  return {
    clock: { now: () => new Date('2026-01-01T12:00:00.000Z') },
    ids: { next: () => '00000000-0000-4000-8000-000000000001' },
    uow: new InMemoryUnitOfWork(),
    events: new RecordingEventSink(),
    settings: new StaticSettings(),
    toggles: new StaticToggles(),
    logger: newRecordingLogger(),
  };
}

function buildPorts(): LearningPorts {
  const sources = new FakeLearningSources();
  sources.setMetricCounts({
    dorPassedFirstTry: 2,
    dorTotalTickets: 4,
    totalReviewRounds: 0,
    pullRequestCount: 0,
    aiFindingsAccepted: 1,
    aiFindingsWithVerdict: 2,
    findingsByLens: {
      correctness: { falsePositiveDismissed: 1, findingsWithVerdict: 4 },
      'security-privacy': { falsePositiveDismissed: 0, findingsWithVerdict: 0 },
    },
    claimsWithReferences: 3,
    claimsTotal: 5,
    unitProposalsAccepted: 1,
    unitProposalsDecided: 2,
    staleUnitCount: 7,
    knowledgeGapsOpened: 2,
    knowledgeGapsClosed: 1,
  });
  return {
    repo: new InMemoryLearningRepository(),
    sources,
    proposals: new RecordingProposalSink(),
    modelJobs: new FakeModelJobs(),
  };
}

describe('MetricsService compute', () => {
  it('computes false-positive rate per lens and review rounds per PR with zero denominator giving null', async () => {
    const service = new MetricsService(buildDeps(), buildPorts());
    const metrics = await service.compute(ctx, {
      from: new Date('2026-01-01T00:00:00.000Z'),
      to: new Date('2026-01-02T00:00:00.000Z'),
    });
    expect(metrics.ok).toBe(true);
    if (!metrics.ok) {
      return;
    }
    expect(metrics.value.review_rounds_per_pr).toBeNull();
    expect(metrics.value.false_positive_rate_per_lens.correctness).toBe(0.25);
    expect(metrics.value.false_positive_rate_per_lens['security-privacy']).toBeNull();
    for (const dimension of REVIEW_DIMENSIONS) {
      expect(Object.keys(metrics.value.false_positive_rate_per_lens)).not.toContain(
        `${dimension}ByPerson`,
      );
    }
  });

  it('metrics response contains no per-person keys', async () => {
    const service = new MetricsService(buildDeps(), buildPorts());
    const metrics = await service.compute(ctx, {
      from: new Date('2026-01-01T00:00:00.000Z'),
      to: new Date('2026-01-02T00:00:00.000Z'),
    });
    expect(metrics.ok).toBe(true);
    if (!metrics.ok) {
      return;
    }
    expect(Object.keys(metrics.value).sort()).toEqual([
      'ai_finding_acceptance_share',
      'claims_with_references_share',
      'dor_first_try_share',
      'false_positive_rate_per_lens',
      'knowledge_gaps_closed',
      'knowledge_gaps_opened',
      'review_rounds_per_pr',
      'stale_unit_count',
      'unit_proposal_acceptance_rate',
    ]);
    const allowedLenses: readonly string[] = REVIEW_DIMENSIONS;
    for (const lens of Object.keys(metrics.value.false_positive_rate_per_lens)) {
      expect(allowedLenses).toContain(lens);
    }
  });

  it('returns non-null review rounds per PR when counts allow', async () => {
    const sources = new FakeLearningSources();
    sources.setMetricCounts({
      dorPassedFirstTry: 2,
      dorTotalTickets: 4,
      totalReviewRounds: 6,
      pullRequestCount: 3,
      aiFindingsAccepted: 1,
      aiFindingsWithVerdict: 2,
      findingsByLens: {
        correctness: { falsePositiveDismissed: 0, findingsWithVerdict: 0 },
        'security-privacy': { falsePositiveDismissed: 0, findingsWithVerdict: 0 },
      },
      claimsWithReferences: 0,
      claimsTotal: 0,
      unitProposalsAccepted: 0,
      unitProposalsDecided: 0,
      staleUnitCount: 0,
      knowledgeGapsOpened: 0,
      knowledgeGapsClosed: 0,
    });
    const ports: LearningPorts = {
      repo: new InMemoryLearningRepository(),
      sources,
      proposals: new RecordingProposalSink(),
      modelJobs: new FakeModelJobs(),
    };
    const service = new MetricsService(buildDeps(), ports);
    const metrics = await service.compute(ctx, {
      from: new Date('2026-01-01T00:00:00.000Z'),
      to: new Date('2026-01-02T00:00:00.000Z'),
    });
    expect(metrics.ok).toBe(true);
    if (metrics.ok) {
      expect(metrics.value.review_rounds_per_pr).toBe(2);
    }
  });

  it('rejects an inverted or invalid date range', async () => {
    const service = new MetricsService(buildDeps(), buildPorts());
    const inverted = await service.compute(ctx, {
      from: new Date('2026-02-01T00:00:00.000Z'),
      to: new Date('2026-01-01T00:00:00.000Z'),
    });
    expect(inverted.ok).toBe(false);
    const invalid = await service.compute(ctx, {
      from: new Date('not-a-date'),
      to: new Date('2026-01-02T00:00:00.000Z'),
    });
    expect(invalid.ok).toBe(false);
  });
});
