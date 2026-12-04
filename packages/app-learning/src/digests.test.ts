// SPDX-License-Identifier: Apache-2.0
import type { AppDeps, Tx, UnitOfWork, UseCaseContext } from '@ambrosio/app-kit';
import {
  InMemoryUnitOfWork,
  RecordingEventSink,
  StaticSettings,
  StaticToggles,
  newRecordingLogger,
} from '@ambrosio/app-kit/testing';
import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';
import { describe, expect, it } from 'vitest';

import type { DigestKind, DigestItemDraft } from '@ambrosio/domain-learning';
import { DAILY_CARDS_MAX, DAILY_CARDS_MIN, DigestService } from './digests';
import type {
  DailySourceData,
  DigestPorts,
  DigestRepository,
  DigestSources,
  OutboxDraftInput,
  OutboxDrafts,
  OvernightSourceData,
  StoredDigest,
  StoredLearningCard,
  StudyItemRequest,
  StudyItems,
  UnitReference,
  WeeklySourceData,
} from './ports/digests';
import type { DigestV2Sections, DigestV2SectionsProvider } from './ports/lessons';
import type {
  ModelJobRequest,
  ModelJobs,
  ProposalDecision,
  ProposalSink,
  SubmittedProposalRecord,
} from './ports/learning';

const ctx: UseCaseContext = {
  actor: 'human:test.user',
  workspaceId: '22222222-2222-4222-8222-222222222222',
  requestId: '33333333-3333-4333-8333-333333333333',
};

const NOW = new Date('2026-01-01T12:00:00.000Z');

function draft(id: string, references: DigestItemDraft['references'], extra = {}): DigestItemDraft {
  return { id, statement: `statement ${id}`, references, ...extra };
}

const unit = (ref: string): DigestItemDraft['references'] => [{ kind: 'unit', ref }];
const pr = (number: number): DigestItemDraft['references'] => [
  { kind: 'pr', repo: 'acme/app', number },
];

class InMemoryDigests implements DigestRepository {
  readonly rows: StoredDigest[] = [];

  find(
    _tx: Tx,
    workspaceId: string,
    kind: DigestKind,
    period: string,
  ): Promise<Result<StoredDigest | null, AppError>> {
    const row = this.rows.find(
      (candidate) =>
        candidate.workspaceId === workspaceId &&
        candidate.kind === kind &&
        candidate.period === period,
    );
    return Promise.resolve(ok(row ?? null));
  }

  save(_tx: Tx, digest: StoredDigest): Promise<void> {
    const index = this.rows.findIndex((row) => row.id === digest.id);
    if (index >= 0) {
      this.rows[index] = digest;
    } else {
      this.rows.push(digest);
    }
    return Promise.resolve();
  }

  list(
    _tx: Tx,
    workspaceId: string,
    filter: { readonly kind?: DigestKind },
  ): Promise<Result<readonly StoredDigest[], AppError>> {
    return Promise.resolve(
      ok(
        this.rows.filter(
          (row) =>
            row.workspaceId === workspaceId &&
            (filter.kind === undefined || row.kind === filter.kind),
        ),
      ),
    );
  }
}

/** Restores the stored rows when a unit of work rolls back, as a database transaction would. */
class RestoringUnitOfWork implements UnitOfWork {
  readonly inner = new InMemoryUnitOfWork();
  private readonly rows: StoredDigest[];

  constructor(rows: StoredDigest[]) {
    this.rows = rows;
  }

  async run<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    const saved = [...this.rows];
    try {
      return await this.inner.run(fn);
    } catch (error) {
      this.rows.splice(0, this.rows.length, ...saved);
      throw error;
    }
  }

  read<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.inner.read(fn);
  }
}

class ScriptedSources implements DigestSources {
  slackSelfDm = false;
  references: UnitReference[] = [];
  daily_: DailySourceData = {
    asOf: NOW,
    mergedPrsInWatchedAreas: [draft('pr-1', pr(1))],
    prGraph: [],
    myRunsAndReviews: [draft('run-1', [{ kind: 'run', id: 'run-1' }])],
    ticketChangesOnMyTickets: [],
    notesIngested: [draft('note-1', unit('note@r1'))],
    suggestedResearchQuestions: [draft('q-1', unit('scala@r1'))],
    restrictedItemIds: [],
  };
  weekly_: WeeklySourceData = {
    themesOfTheWeek: [draft('theme-1', unit('scala@r1'))],
    knowledgeGrowthByBook: [{ bookKey: 'backend', unitCount: 4 }],
    acceptedAndRejectedProposals: [draft('prop-1', unit('scala@r2'), { proposalId: 'proposal-1' })],
    mostStaleAreas: [draft('stale-1', unit('infra@r1'))],
    learningProgress: [draft('progress-1', unit('scala@r1'))],
    recommendedReading: [draft('read-1', unit('book@r1'))],
    retrospectivePatterns: [draft('retro-1', [{ kind: 'event', id: 'event-1' }])],
    ecosystemDrift: [{ label: 'skills', count: 2 }],
    weeklyCost: { currency: 'USD', amount: 3.5 },
    restrictedItemIds: [],
  };

  overnight_: OvernightSourceData | null = null;

  overnight(): Promise<Result<OvernightSourceData, AppError>> {
    return Promise.resolve(
      this.overnight_ === null ? err(appError('unavailable', 'not scripted')) : ok(this.overnight_),
    );
  }

  daily(): Promise<Result<DailySourceData, AppError>> {
    return Promise.resolve(ok(this.daily_));
  }

  weekly(): Promise<Result<WeeklySourceData, AppError>> {
    return Promise.resolve(ok(this.weekly_));
  }

  resolveUnitReferences(
    _tx: Tx,
    _ctx: UseCaseContext,
    unitIds: readonly string[],
  ): Promise<Result<readonly UnitReference[], AppError>> {
    return Promise.resolve(
      ok(this.references.filter((reference) => unitIds.includes(reference.unitId))),
    );
  }

  deliversToSlackSelfDm(): Promise<Result<boolean, AppError>> {
    return Promise.resolve(ok(this.slackSelfDm));
  }
}

class RecordingOutbox implements OutboxDrafts {
  readonly drafts: OutboxDraftInput[] = [];
  fail = false;

  createDraft(
    _tx: Tx,
    _ctx: UseCaseContext,
    input: OutboxDraftInput,
  ): Promise<Result<{ readonly draftId: string }, AppError>> {
    if (this.fail) {
      return Promise.resolve(err(appError('external_failed', 'outbox is unavailable')));
    }
    this.drafts.push(input);
    return Promise.resolve(ok({ draftId: `draft-${String(this.drafts.length)}` }));
  }
}

class ScriptedModelJobs implements ModelJobs {
  readonly requests: ModelJobRequest[] = [];
  result: Result<unknown, AppError> = err(appError('external_failed', 'model job failed'));

  run(_ctx: UseCaseContext, request: ModelJobRequest): Promise<Result<unknown, AppError>> {
    this.requests.push(request);
    return Promise.resolve(this.result);
  }
}

class RecordingProposals implements ProposalSink {
  readonly decisions: { proposalId: string; decision: ProposalDecision }[] = [];

  submit(): Promise<Result<SubmittedProposalRecord, AppError>> {
    return Promise.resolve(err(appError('unavailable', 'not used')));
  }

  decide(
    _tx: Tx,
    _ctx: UseCaseContext,
    input: { readonly proposalId: string; readonly decision: ProposalDecision },
  ): Promise<Result<void, AppError>> {
    this.decisions.push({ proposalId: input.proposalId, decision: input.decision });
    return Promise.resolve(ok(undefined));
  }
}

class RecordingStudyItems implements StudyItems {
  readonly requests: StudyItemRequest[] = [];

  add(
    _tx: Tx,
    _ctx: UseCaseContext,
    input: StudyItemRequest,
  ): Promise<Result<{ readonly studyItemId: string }, AppError>> {
    this.requests.push(input);
    return Promise.resolve(ok({ studyItemId: `study-${String(this.requests.length)}` }));
  }
}

function card(index: number): StoredLearningCard {
  return {
    id: `card-${String(index)}`,
    workspaceId: ctx.workspaceId,
    unitId: `unit-${String(index)}`,
    dueAt: `2026-01-01T0${String(index)}:00:00.000Z`,
    fsrsState: {
      due: NOW.toISOString(),
      stability: 0,
      difficulty: 0,
      elapsed_days: 0,
      scheduled_days: 0,
      reps: 0,
      lapses: 0,
      state: 0,
    },
  };
}

function build(): {
  service: DigestService;
  repo: InMemoryDigests;
  sources: ScriptedSources;
  outbox: RecordingOutbox;
  modelJobs: ScriptedModelJobs;
  proposals: RecordingProposals;
  studyItems: RecordingStudyItems;
  events: RecordingEventSink;
  logger: ReturnType<typeof newRecordingLogger>;
  dueCards: { cards: StoredLearningCard[] };
  uow: RestoringUnitOfWork;
  v2: { provider: DigestV2SectionsProvider | undefined };
} {
  const events = new RecordingEventSink();
  const logger = newRecordingLogger();
  let counter = 0;
  const repo = new InMemoryDigests();
  const uow = new RestoringUnitOfWork(repo.rows);
  const deps: AppDeps = {
    clock: { now: () => NOW },
    ids: {
      next: () => {
        counter += 1;
        return `digest-${String(counter).padStart(3, '0')}`;
      },
    },
    uow,
    events,
    settings: new StaticSettings(),
    toggles: new StaticToggles(),
    logger,
  };
  const sources = new ScriptedSources();
  const outbox = new RecordingOutbox();
  const modelJobs = new ScriptedModelJobs();
  const proposals = new RecordingProposals();
  const studyItems = new RecordingStudyItems();
  const dueCards = { cards: [] as StoredLearningCard[] };
  const v2: { provider: DigestV2SectionsProvider | undefined } = { provider: undefined };
  const ports: DigestPorts = {
    repo,
    sources,
    outbox,
    modelJobs,
    proposals,
    studyItems,
    cards: {
      due: (_ctx, options) => Promise.resolve(ok(dueCards.cards.slice(0, options.limit))),
    },
    v2Sections: {
      buildDigestSections: (callCtx, period) =>
        v2.provider === undefined
          ? Promise.resolve(err(appError('unavailable', 'no sections')))
          : v2.provider.buildDigestSections(callCtx, period),
    },
  };
  return {
    service: new DigestService(deps, ports),
    repo,
    sources,
    outbox,
    modelJobs,
    proposals,
    studyItems,
    events,
    logger,
    dueCards,
    uow,
    v2,
  };
}

function seedCards(context: ReturnType<typeof build>, count: number): void {
  for (let index = 1; index <= count; index += 1) {
    context.dueCards.cards.push(card(index));
    context.sources.references.push({
      unitId: `unit-${String(index)}`,
      ref: `card-unit-${String(index)}@r1`,
      title: `Card ${String(index)}`,
      restricted: false,
    });
  }
}

function sectionKeys(digest: StoredDigest): readonly string[] {
  return digest.content.sections.map((section) => section.key);
}

describe('DigestService daily digest', () => {
  it('orders sections, includes three to five cards and drops unreferenced items', async () => {
    const context = build();
    seedCards(context, 7);
    context.sources.daily_ = {
      ...context.sources.daily_,
      notesIngested: [draft('note-1', unit('note@r1')), draft('note-orphan', [])],
    };
    const result = await context.service.generate(ctx, { kind: 'daily', period: '2026-01-01' });
    if (!result.ok) {
      throw new Error(result.error.message);
    }
    expect(sectionKeys(result.value)).toEqual([
      'mergedPrsInWatchedAreas',
      'myRunsAndReviews',
      'notesIngested',
      'learningCards',
      'suggestedResearchQuestions',
    ]);
    const cards = result.value.content.sections.find((section) => section.key === 'learningCards');
    expect(cards?.items?.length).toBeGreaterThanOrEqual(DAILY_CARDS_MIN);
    expect(cards?.items?.length).toBeLessThanOrEqual(DAILY_CARDS_MAX);
    const notes = result.value.content.sections.find((section) => section.key === 'notesIngested');
    expect(notes?.items?.map((item) => item.id)).toEqual(['note-1']);
    expect(
      context.logger.entries.some(
        (entry) => entry.level === 'warn' && entry.fields['itemId'] === 'note-orphan',
      ),
    ).toBe(true);
    for (const item of result.value.content.sections.flatMap((section) => section.items ?? [])) {
      expect(item.references.length).toBeGreaterThan(0);
      expect(item.actions).toContain('research_this');
    }
  });
});

describe('DigestService prose', () => {
  it('keeps restricted items out of the model input', async () => {
    const context = build();
    context.sources.daily_ = {
      ...context.sources.daily_,
      restrictedItemIds: ['run-1'],
    };
    context.modelJobs.result = ok({ prose: 'A quiet day.', citedItemIds: ['pr-1'] });
    const result = await context.service.generate(ctx, { kind: 'daily', period: '2026-01-01' });
    if (!result.ok) {
      throw new Error(result.error.message);
    }
    const sent = JSON.stringify(context.modelJobs.requests[0]?.input);
    expect(sent).toContain('pr-1');
    expect(sent).not.toContain('run-1');
    expect(result.value.content.prose).toBe('A quiet day.');
    expect(result.value.content.proseUnavailable).toBe(false);
    expect(
      result.value.content.sections.flatMap((section) => section.items ?? []).map((i) => i.id),
    ).toContain('run-1');
  });

  it('stores the digest without prose when the model job fails', async () => {
    const context = build();
    const result = await context.service.generate(ctx, { kind: 'daily', period: '2026-01-01' });
    if (!result.ok) {
      throw new Error(result.error.message);
    }
    expect(result.value.content.prose).toBeNull();
    expect(result.value.content.proseUnavailable).toBe(true);
    expect(context.repo.rows).toHaveLength(1);
  });

  it('rejects prose that cites an item outside the digest', async () => {
    const context = build();
    context.modelJobs.result = ok({
      prose: 'Mentions a stranger.',
      citedItemIds: ['unknown-item'],
    });
    const result = await context.service.generate(ctx, { kind: 'daily', period: '2026-01-01' });
    if (!result.ok) {
      throw new Error(result.error.message);
    }
    expect(result.value.content.prose).toBeNull();
    expect(result.value.content.proseUnavailable).toBe(true);
  });
});

describe('DigestService delivery', () => {
  it('creates one self-DM draft and sends nothing when the preference includes Slack', async () => {
    const context = build();
    context.sources.slackSelfDm = true;
    const result = await context.service.generate(ctx, { kind: 'daily', period: '2026-01-01' });
    if (!result.ok) {
      throw new Error(result.error.message);
    }
    expect(context.outbox.drafts).toHaveLength(1);
    expect(context.outbox.drafts[0]?.destination).toEqual({ type: 'dm', to: 'self' });
    expect(context.outbox.drafts[0]?.source).toEqual({ kind: 'digest', id: result.value.id });
  });

  it('creates no draft when the preference excludes Slack', async () => {
    const context = build();
    const result = await context.service.generate(ctx, { kind: 'daily', period: '2026-01-01' });
    expect(result.ok).toBe(true);
    expect(context.outbox.drafts).toHaveLength(0);
  });
});

describe('DigestService weekly digest and storage', () => {
  it('orders weekly sections with statistics and references', async () => {
    const context = build();
    const result = await context.service.generate(ctx, { kind: 'weekly', period: '2026-W01' });
    if (!result.ok) {
      throw new Error(result.error.message);
    }
    expect(sectionKeys(result.value)).toEqual([
      'themesOfTheWeek',
      'knowledgeGrowthByBook',
      'acceptedAndRejectedProposals',
      'mostStaleAreas',
      'learningProgress',
      'recommendedReading',
      'retrospectivePatterns',
      'ecosystemDrift',
      'weeklyCost',
    ]);
    const growth = result.value.content.sections.find(
      (section) => section.key === 'knowledgeGrowthByBook',
    );
    expect(growth?.statistics).toEqual([{ label: 'backend', value: '4' }]);
  });

  it('returns the stored digest for the same kind and period without a second event', async () => {
    const context = build();
    const first = await context.service.generate(ctx, { kind: 'weekly', period: '2026-W01' });
    const second = await context.service.generate(ctx, { kind: 'weekly', period: '2026-W01' });
    if (!first.ok || !second.ok) {
      throw new Error('generate failed');
    }
    expect(second.value.id).toBe(first.value.id);
    expect(context.repo.rows).toHaveLength(1);
    expect(context.events.events.filter((event) => event.type === 'digest.created')).toHaveLength(
      1,
    );
  });

  it('replaces the stored row when forced', async () => {
    const context = build();
    const first = await context.service.generate(ctx, { kind: 'weekly', period: '2026-W01' });
    const forced = await context.service.generate(ctx, {
      kind: 'weekly',
      period: '2026-W01',
      force: true,
    });
    if (!first.ok || !forced.ok) {
      throw new Error('generate failed');
    }
    expect(forced.value.id).toBe(first.value.id);
    expect(context.repo.rows).toHaveLength(1);
    expect(context.events.events.filter((event) => event.type === 'digest.created')).toHaveLength(
      2,
    );
  });

  it('rejects an empty period', async () => {
    const context = build();
    const result = await context.service.generate(ctx, { kind: 'daily', period: '' });
    expect(!result.ok && result.error.code).toBe('validation_failed');
  });
});

describe('DigestService item actions', () => {
  it('creates one study item from a digest item with its statement as the reason', async () => {
    const context = build();
    await context.service.generate(ctx, { kind: 'weekly', period: '2026-W01' });
    const result = await context.service.researchThis(ctx, 'stale-1');
    expect(result.ok).toBe(true);
    expect(context.studyItems.requests).toHaveLength(1);
    expect(context.studyItems.requests[0]?.reason).toBe('statement stale-1');
    const missing = await context.service.researchThis(ctx, 'nope');
    expect(!missing.ok && missing.error.code).toBe('not_found');
    expect(context.studyItems.requests).toHaveLength(1);
  });

  it('routes an accepted proposal through the proposal sink for a human only', async () => {
    const context = build();
    await context.service.generate(ctx, { kind: 'weekly', period: '2026-W01' });
    const machine = await context.service.decideProposal(
      { ...ctx, actor: 'job:digest' },
      'prop-1',
      'accept',
    );
    expect(!machine.ok && machine.error.code).toBe('forbidden');
    const human = await context.service.decideProposal(ctx, 'prop-1', 'accept');
    expect(human.ok).toBe(true);
    expect(context.proposals.decisions).toEqual([{ proposalId: 'proposal-1', decision: 'accept' }]);
    const plain = await context.service.decideProposal(ctx, 'theme-1', 'accept');
    expect(!plain.ok && plain.error.code).toBe('validation_failed');
  });
});

const SECTIONS: DigestV2Sections = {
  period: '2026-01-01',
  gapQuestions: [{ id: 'gap-1', scope: 'billing', text: 'Who owns refunds?', audience: 'owner' }],
  principleChallenges: [],
  principleChoices: [],
  promotedLessons: [{ id: 'lesson-1', statement: 'retry: back off' }],
  changesetVerdicts: [],
  openContests: [],
  colleagueQuestionDrafts: [],
  answerRates: [{ scope: 'billing', asked: 2, answered: 1, rate: 0.5 }],
};

describe('DigestService overnight digest', () => {
  it('composes, stores and announces an overnight digest', async () => {
    const context = build();
    context.sources.overnight_ = {
      dream: { shadow: false, proposals: [], shadowProposalCount: 0 },
      ambrosioHealth: [draft('health-1', [{ kind: 'event', id: 'event-1' }])],
      codeDrift: [draft('drift-1', unit('deploy@r1'))],
      conflictsAwaitingMe: [],
      preparationForToday: [draft('prep-1', unit('standup@r1'))],
      restrictedItemIds: [],
    };
    const result = await context.service.generate(ctx, { kind: 'overnight', period: '2026-01-01' });
    if (!result.ok) {
      throw new Error(result.error.message);
    }
    expect(result.value.kind).toBe('overnight');
    const ids = result.value.content.sections.flatMap((section) =>
      (section.items ?? []).map((item) => item.id),
    );
    expect(ids).toEqual(expect.arrayContaining(['health-1', 'drift-1', 'prep-1']));
    expect(context.events.events.map((event) => event.type)).toEqual(['digest.created']);
  });
});

describe('DigestService hardening', () => {
  it('rolls back the stored row and the event when the Slack draft fails', async () => {
    const context = build();
    context.sources.slackSelfDm = true;
    context.outbox.fail = true;
    const result = await context.service.generate(ctx, { kind: 'daily', period: '2026-01-01' });
    expect(result.ok).toBe(false);
    expect(result.ok ? null : result.error.code).toBe('external_failed');
    expect(context.repo.rows).toHaveLength(0);
    expect(context.events.events).toHaveLength(0);
    expect(context.uow.inner.rollbacks).toBe(1);
  });

  it('keeps restricted cards and restricted pull requests out of the draft text', async () => {
    const context = build();
    context.sources.slackSelfDm = true;
    seedCards(context, 4);
    const restrictedReference = context.sources.references[0];
    if (restrictedReference === undefined) {
      throw new Error('expected a seeded reference');
    }
    context.sources.references[0] = { ...restrictedReference, restricted: true };
    context.sources.daily_ = {
      ...context.sources.daily_,
      mergedPrsInWatchedAreas: [draft('pr-1', pr(1)), draft('pr-2', pr(2))],
      restrictedItemIds: ['pr-1'],
    };
    const result = await context.service.generate(ctx, { kind: 'daily', period: '2026-01-01' });
    if (!result.ok) {
      throw new Error(result.error.message);
    }
    const text = context.outbox.drafts[0]?.text ?? '';
    expect(text).not.toContain('statement pr-1');
    expect(text).not.toContain('Review: Card 1');
    expect(text).toContain('statement pr-2');
    expect(text).toContain('Review: Card 2');
    const stored = result.value.content.sections.flatMap((section) => section.items ?? []);
    expect(stored.map((item) => item.id)).toContain('pr-1');
  });

  it('leaves out a section whose items are all restricted', async () => {
    const context = build();
    context.sources.slackSelfDm = true;
    context.sources.daily_ = {
      ...context.sources.daily_,
      restrictedItemIds: ['pr-1'],
    };
    const result = await context.service.generate(ctx, { kind: 'daily', period: '2026-01-01' });
    expect(result.ok).toBe(true);
    const text = context.outbox.drafts[0]?.text ?? '';
    expect(text).not.toContain('mergedPrsInWatchedAreas');
    expect(text).toContain('myRunsAndReviews');
  });

  it('drops a card with a malformed due time, logs it and does not throw', async () => {
    const context = build();
    seedCards(context, 4);
    const broken = context.dueCards.cards[0];
    if (broken === undefined) {
      throw new Error('expected a seeded card');
    }
    context.dueCards.cards[0] = { ...broken, dueAt: 'tomorrow-ish' };
    const result = await context.service.generate(ctx, { kind: 'daily', period: '2026-01-01' });
    if (!result.ok) {
      throw new Error(result.error.message);
    }
    const cards = result.value.content.sections.find((section) => section.key === 'learningCards');
    expect(cards?.items?.map((item) => item.id)).toEqual([
      'card:card-2',
      'card:card-3',
      'card:card-4',
    ]);
    expect(
      context.logger.entries.some(
        (entry) =>
          entry.level === 'warn' &&
          entry.message === 'digest item dropped: malformed dueAt' &&
          entry.fields['itemId'] === 'card:card-1',
      ),
    ).toBe(true);
  });

  it('checks the unit reference before the due time', async () => {
    const context = build();
    seedCards(context, 4);
    const first = context.dueCards.cards[0];
    if (first === undefined) {
      throw new Error('expected a seeded card');
    }
    context.dueCards.cards[0] = { ...first, dueAt: 'tomorrow-ish' };
    context.sources.references.shift();
    const result = await context.service.generate(ctx, { kind: 'daily', period: '2026-01-01' });
    expect(result.ok).toBe(true);
    const messages = context.logger.entries
      .filter((entry) => entry.fields['itemId'] === 'card:card-1')
      .map((entry) => entry.message);
    expect(messages).toEqual(['digest item dropped: no reference']);
  });

  it('leaves out cards that are not yet due', async () => {
    const context = build();
    seedCards(context, 4);
    const later = context.dueCards.cards[3];
    if (later === undefined) {
      throw new Error('expected a seeded card');
    }
    context.dueCards.cards[3] = { ...later, dueAt: '2026-01-02T00:00:00.000Z' };
    const result = await context.service.generate(ctx, { kind: 'daily', period: '2026-01-01' });
    if (!result.ok) {
      throw new Error(result.error.message);
    }
    const cards = result.value.content.sections.find((section) => section.key === 'learningCards');
    expect(cards?.items?.map((item) => item.id)).toEqual([
      'card:card-1',
      'card:card-2',
      'card:card-3',
    ]);
  });

  it('stores the extra learning sections on daily and overnight digests only', async () => {
    const context = build();
    context.v2.provider = { buildDigestSections: () => Promise.resolve(ok(SECTIONS)) };
    context.sources.overnight_ = {
      dream: { shadow: false, proposals: [], shadowProposalCount: 0 },
      ambrosioHealth: [],
      codeDrift: [],
      conflictsAwaitingMe: [],
      preparationForToday: [],
      restrictedItemIds: [],
    };
    const daily = await context.service.generate(ctx, { kind: 'daily', period: '2026-01-01' });
    const overnight = await context.service.generate(ctx, {
      kind: 'overnight',
      period: '2026-01-01',
    });
    const weekly = await context.service.generate(ctx, { kind: 'weekly', period: '2026-W01' });
    expect(daily.ok && daily.value.content.v2Sections).toEqual(SECTIONS);
    expect(overnight.ok && overnight.value.content.v2Sections).toEqual(SECTIONS);
    expect(weekly.ok && weekly.value.content.v2Sections).toBeUndefined();
  });

  it('still stores the digest when the extra learning sections cannot be built', async () => {
    const context = build();
    const result = await context.service.generate(ctx, { kind: 'daily', period: '2026-01-01' });
    expect(result.ok).toBe(true);
    expect(result.ok && result.value.content.v2Sections).toBeUndefined();
    expect(
      context.logger.entries.some((entry) => entry.message === 'digest v2 sections unavailable'),
    ).toBe(true);
  });
});
