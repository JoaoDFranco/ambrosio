// SPDX-License-Identifier: Apache-2.0
import type { AppDeps, Tx, UseCaseContext } from '@ambrosio/app-kit';
import {
  InMemoryUnitOfWork,
  RecordingEventSink,
  StaticSettings,
  StaticToggles,
  newRecordingLogger,
} from '@ambrosio/app-kit/testing';
import type { RunCorrectionProposal } from '@ambrosio/domain-learning';
import { ok, type Result } from '@ambrosio/kernel';
import type { LessonCandidateV2 } from '@ambrosio/schemas';
import { describe, expect, it } from 'vitest';

import {
  DIGEST_QUESTIONS_PER_DAY,
  DIGEST_QUESTIONS_PER_SCOPE,
  LESSON_ARCHIVE_DAYS,
  LessonsAndDigestV2Service,
} from './lessons-and-digest-v2-service';
import type {
  DigestGapQuestion,
  DigestV2Item,
  DigestV2Sources,
  LessonCandidateInput,
  LessonCandidateRepository,
  LessonProposalSink,
  LessonPromotionProposal,
  ScopeAnswerRate,
} from './ports/lessons';

const ctx: UseCaseContext = {
  actor: 'human:test.user',
  workspaceId: '22222222-2222-4222-8222-222222222222',
  requestId: '33333333-3333-4333-8333-333333333333',
};

const NOW = new Date('2026-06-01T12:00:00.000Z');
const MS_PER_DAY = 86_400_000;

function uuid(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

class FakeCandidates implements LessonCandidateRepository {
  readonly rows = new Map<string, LessonCandidateV2>();

  findByIdentity(
    _tx: Tx,
    _ctx: UseCaseContext,
    identity: { trigger: string; action: string },
  ): Promise<Result<LessonCandidateV2 | null>> {
    const found = [...this.rows.values()].find(
      (row) => row.trigger === identity.trigger && row.action === identity.action,
    );
    return Promise.resolve(ok(found ?? null));
  }

  save(_tx: Tx, _ctx: UseCaseContext, candidate: LessonCandidateV2): Promise<Result<void>> {
    this.rows.set(candidate.id, candidate);
    return Promise.resolve(ok(undefined));
  }

  listOpen(): Promise<Result<readonly LessonCandidateV2[]>> {
    return Promise.resolve(ok([...this.rows.values()].filter((row) => row.status === 'open')));
  }

  listPromoted(): Promise<Result<readonly LessonCandidateV2[]>> {
    return Promise.resolve(ok([...this.rows.values()].filter((row) => row.status === 'promoted')));
  }
}

class FakeProposals implements LessonProposalSink {
  readonly promotions: LessonPromotionProposal[] = [];
  readonly corrections: RunCorrectionProposal[] = [];

  submitPromotion(
    _tx: Tx,
    _ctx: UseCaseContext,
    proposal: LessonPromotionProposal,
  ): Promise<Result<{ proposalId: string }>> {
    this.promotions.push(proposal);
    return Promise.resolve(ok({ proposalId: `promotion-${String(this.promotions.length)}` }));
  }

  submitRunCorrection(
    _tx: Tx,
    _ctx: UseCaseContext,
    proposal: RunCorrectionProposal,
  ): Promise<Result<{ proposalId: string }>> {
    this.corrections.push(proposal);
    return Promise.resolve(ok({ proposalId: `correction-${String(this.corrections.length)}` }));
  }
}

class FakeDigestSources implements DigestV2Sources {
  questions: DigestGapQuestion[] = [];
  rates: ScopeAnswerRate[] = [];
  items: DigestV2Item[] = [];

  gapQuestions(): Promise<Result<readonly DigestGapQuestion[]>> {
    return Promise.resolve(ok(this.questions));
  }
  principleChallenges(): Promise<Result<readonly DigestV2Item[]>> {
    return Promise.resolve(ok(this.items));
  }
  principleChoices(): Promise<Result<readonly DigestV2Item[]>> {
    return Promise.resolve(ok([]));
  }
  changesetVerdicts(): Promise<Result<readonly DigestV2Item[]>> {
    return Promise.resolve(ok([]));
  }
  openContests(): Promise<Result<readonly DigestV2Item[]>> {
    return Promise.resolve(ok([]));
  }
  answerRates(): Promise<Result<readonly ScopeAnswerRate[]>> {
    return Promise.resolve(ok(this.rates));
  }
}

function build() {
  let counter = 100;
  const deps: AppDeps = {
    clock: { now: () => NOW },
    ids: {
      next: () => {
        counter += 1;
        return uuid(counter);
      },
    },
    uow: new InMemoryUnitOfWork(),
    events: new RecordingEventSink(),
    toggles: new StaticToggles(),
    settings: new StaticSettings(),
    logger: newRecordingLogger(),
  };
  const candidates = new FakeCandidates();
  const proposals = new FakeProposals();
  const digest = new FakeDigestSources();
  const service = new LessonsAndDigestV2Service(deps, { candidates, proposals, digest });
  return { service, candidates, proposals, digest };
}

function reflection(overrides: Partial<LessonCandidateInput> = {}): LessonCandidateInput {
  return {
    trigger: 'flaky integration test',
    action: 'rerun with a fixed seed',
    observedOutcome: 'the suite passed',
    limits: null,
    signalType: 'ci',
    workItemId: uuid(1),
    positive: true,
    fromRetry: false,
    episodeIds: [uuid(50)],
    ...overrides,
  };
}

function question(
  id: string,
  scope: string,
  audience: 'owner' | 'colleague' = 'owner',
): DigestGapQuestion {
  return { id, scope, text: `question ${id}`, audience };
}

describe('LessonsAndDigestV2Service reflections', () => {
  it('stores a reflection as a synthetic open candidate', async () => {
    const h = build();
    const result = await h.service.recordReflection(ctx, reflection());
    expect(result.ok && result.value.eligible).toBe(false);
    const stored = [...h.candidates.rows.values()];
    expect(stored).toHaveLength(1);
    expect(stored[0]?.authorityClass).toBe('synthetic');
    expect(stored[0]?.status).toBe('open');
  });

  it('keeps a candidate ineligible after five retries on one work item and eligible after a second item', async () => {
    const h = build();
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const result = await h.service.recordReflection(ctx, reflection({ fromRetry: true }));
      expect(result.ok && result.value.eligible).toBe(false);
    }
    expect(h.candidates.rows.size).toBe(1);
    const second = await h.service.recordReflection(ctx, reflection({ workItemId: uuid(2) }));
    expect(second.ok && second.value.eligible).toBe(true);
  });

  it('becomes eligible after a held-out pass without a second work item', async () => {
    const h = build();
    const result = await h.service.recordReflection(ctx, reflection({ passedHeldOutEval: true }));
    expect(result.ok && result.value.eligible).toBe(true);
  });

  it('rejects a reflection with an empty trigger', async () => {
    const h = build();
    const result = await h.service.recordReflection(ctx, reflection({ trigger: '' }));
    expect(result.ok).toBe(false);
    expect(h.candidates.rows.size).toBe(0);
  });
});

describe('LessonsAndDigestV2Service promotion', () => {
  it('stages one proposal that cites the run and diff records, then marks the candidate promoted', async () => {
    const h = build();
    await h.service.recordReflection(ctx, reflection({ episodeIds: [uuid(51), uuid(50)] }));
    await h.service.recordReflection(ctx, reflection({ workItemId: uuid(2) }));
    const first = await h.service.promoteEligible(ctx);
    expect(first.ok && first.value.proposals).toBe(1);
    expect(h.proposals.promotions[0]?.evidence.episodeIds).toEqual([uuid(50), uuid(51)]);
    expect(h.proposals.promotions[0]?.evidence.workItemIds).toEqual([uuid(1), uuid(2)]);
    const again = await h.service.promoteEligible(ctx);
    expect(again.ok && again.value.proposals).toBe(0);
    expect(h.proposals.promotions).toHaveLength(1);
  });

  it('refuses promotion without a primary evidence record', async () => {
    const h = build();
    await h.service.recordReflection(ctx, reflection({ episodeIds: [] }));
    await h.service.recordReflection(ctx, reflection({ workItemId: uuid(2), episodeIds: [] }));
    const result = await h.service.promoteEligible(ctx);
    expect(result.ok && result.value.proposals).toBe(0);
    expect(result.ok && result.value.refused.map((entry) => entry.reason)).toEqual([
      'no_primary_evidence',
    ]);
    expect(h.proposals.promotions).toHaveLength(0);
    expect([...h.candidates.rows.values()][0]?.status).toBe('open');
  });

  it('does not promote a candidate with a single positive work item', async () => {
    const h = build();
    await h.service.recordReflection(ctx, reflection());
    const result = await h.service.promoteEligible(ctx);
    expect(result.ok && result.value.proposals).toBe(0);
    expect(result.ok && result.value.refused).toEqual([]);
  });
});

describe('LessonsAndDigestV2Service archival', () => {
  it('archives a candidate that is 91 days old and keeps one that is 89 days old', async () => {
    const h = build();
    expect(LESSON_ARCHIVE_DAYS).toBe(90);
    const base = (await h.service.recordReflection(ctx, reflection())).ok;
    expect(base).toBe(true);
    const young = await h.service.recordReflection(ctx, reflection({ trigger: 'other trigger' }));
    expect(young.ok).toBe(true);
    for (const row of h.candidates.rows.values()) {
      const ageDays = row.trigger === 'other trigger' ? 89 : 91;
      h.candidates.rows.set(row.id, {
        ...row,
        createdAt: new Date(NOW.getTime() - ageDays * MS_PER_DAY).toISOString(),
      });
    }
    const result = await h.service.archiveStale(ctx, NOW.toISOString());
    expect(result).toEqual({ ok: true, value: { archived: 1 } });
    const statuses = [...h.candidates.rows.values()].map((row) => [row.trigger, row.status]);
    expect(statuses).toEqual([
      ['flaky integration test', 'archived'],
      ['other trigger', 'open'],
    ]);
  });

  it('rejects a malformed archival time', async () => {
    const h = build();
    expect((await h.service.archiveStale(ctx, 'never')).ok).toBe(false);
  });
});

describe('LessonsAndDigestV2Service run corrections', () => {
  const steps = [
    {
      query: 'select * from orders where id = ?',
      outcome: 'failed' as const,
      independentCheck: false,
      reason: 'syntax error',
    },
    {
      query: 'select * from orders where id = $1',
      outcome: 'passed' as const,
      independentCheck: true,
    },
  ];

  it('stages a query example and a pitfall for a failed query followed by a passing one', async () => {
    const h = build();
    const result = await h.service.extractRunCorrections(ctx, {
      workItemId: uuid(1),
      runId: uuid(7),
      steps,
    });
    expect(result).toEqual({ ok: true, value: { proposals: ['correction-1', 'correction-2'] } });
    expect(h.proposals.corrections.map((entry) => entry.kind)).toEqual([
      'query-example',
      'pitfall',
    ]);
    for (const correction of h.proposals.corrections) {
      expect(correction.runId).toBe(uuid(7));
      expect(Object.keys(correction).some((key) => /author|actor|user|person/i.test(key))).toBe(
        false,
      );
    }
  });

  it('stages nothing when the passing query had no independent check', async () => {
    const h = build();
    const result = await h.service.extractRunCorrections(ctx, {
      workItemId: uuid(1),
      runId: uuid(7),
      steps: [
        steps[0] as (typeof steps)[number],
        { ...(steps[1] as (typeof steps)[number]), independentCheck: false },
      ],
    });
    expect(result).toEqual({ ok: true, value: { proposals: [] } });
    expect(h.proposals.corrections).toHaveLength(0);
  });

  it('rejects a correction request without a run', async () => {
    const h = build();
    const result = await h.service.extractRunCorrections(ctx, {
      workItemId: uuid(1),
      runId: '',
      steps,
    });
    expect(result.ok).toBe(false);
  });
});

describe('LessonsAndDigestV2Service digest sections', () => {
  it('caps questions at three per scope and ten per day in scope then id order', async () => {
    const h = build();
    expect(DIGEST_QUESTIONS_PER_SCOPE).toBe(3);
    expect(DIGEST_QUESTIONS_PER_DAY).toBe(10);
    const scopes = ['e', 'd', 'c', 'b', 'a'];
    h.digest.questions = scopes.flatMap((scope) =>
      [5, 4, 3, 2, 1].map((n) => question(`${scope}-${String(n)}`, scope)),
    );
    const result = await h.service.buildDigestSections(ctx, '2026-06-01');
    if (!result.ok) {
      throw new Error(result.error.message);
    }
    expect(result.value.gapQuestions.map((entry) => entry.id)).toEqual([
      'a-1',
      'a-2',
      'a-3',
      'b-1',
      'b-2',
      'b-3',
      'c-1',
      'c-2',
      'c-3',
      'd-1',
    ]);
  });

  it('returns colleague questions only as unsent drafts that need owner approval', async () => {
    const h = build();
    h.digest.questions = [question('q-1', 'billing'), question('q-2', 'billing', 'colleague')];
    const result = await h.service.buildDigestSections(ctx, '2026-06-01');
    if (!result.ok) {
      throw new Error(result.error.message);
    }
    expect(result.value.gapQuestions.map((entry) => entry.id)).toEqual(['q-1']);
    expect(result.value.colleagueQuestionDrafts).toEqual([
      {
        id: 'q-2',
        scope: 'billing',
        text: 'question q-2',
        sent: false,
        requiresOwnerApproval: true,
      },
    ]);
  });

  it('reports answer rates per scope only', async () => {
    const h = build();
    h.digest.rates = [
      { scope: 'b', asked: 4, answered: 1 },
      { scope: 'a', asked: 0, answered: 0 },
    ];
    const result = await h.service.buildDigestSections(ctx, '2026-06-01');
    if (!result.ok) {
      throw new Error(result.error.message);
    }
    expect(result.value.answerRates).toEqual([
      { scope: 'a', asked: 0, answered: 0, rate: 0 },
      { scope: 'b', asked: 4, answered: 1, rate: 0.25 },
    ]);
  });

  it('lists promoted lessons and orders items by id', async () => {
    const h = build();
    await h.service.recordReflection(ctx, reflection());
    await h.service.recordReflection(ctx, reflection({ workItemId: uuid(2) }));
    await h.service.promoteEligible(ctx);
    h.digest.items = [
      { id: 'z', statement: 'last' },
      { id: 'a', statement: 'first' },
    ];
    const result = await h.service.buildDigestSections(ctx, '2026-06-01');
    if (!result.ok) {
      throw new Error(result.error.message);
    }
    expect(result.value.promotedLessons).toHaveLength(1);
    expect(result.value.principleChallenges.map((item) => item.id)).toEqual(['a', 'z']);
  });

  it('rejects an empty period', async () => {
    const h = build();
    expect((await h.service.buildDigestSections(ctx, '')).ok).toBe(false);
  });
});
