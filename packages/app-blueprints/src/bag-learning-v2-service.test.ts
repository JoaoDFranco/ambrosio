// SPDX-License-Identifier: Apache-2.0
import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import {
  InMemoryUnitOfWork,
  RecordingEventSink,
  StaticSettings,
  StaticToggles,
  newRecordingLogger,
} from '@ambrosio/app-kit/testing';
import type { KnowledgeReference } from '@ambrosio/schemas';
import { describe, expect, it } from 'vitest';

import { BagLearningV2Service, type BagCandidate } from './bag-learning-v2-service.js';
import {
  InMemoryReferenceRepository,
  InMemoryReferenceSignalRepository,
  RecordingBagProposals,
} from './testing/bags-fakes.js';

const ctx: UseCaseContext = {
  actor: 'job:learn',
  workspaceId: '22222222-2222-4222-8222-222222222222',
  requestId: '33333333-3333-4333-8333-333333333333',
};

function reference(overrides: Partial<KnowledgeReference> = {}): KnowledgeReference {
  return {
    key: 'impl/ref/retry@r1',
    agents: ['impl'],
    layer: 'personal',
    kind: 'convention',
    body: 'Prefer the shared retry helper for outbound calls.',
    pointers: [],
    appliesWhen: {},
    origin: 'machine',
    source: { kind: 'manual' },
    status: 'active',
    weight: 0.5,
    usage: { injected: 0, cited: 0 },
    ...overrides,
  };
}

function setup(seed: KnowledgeReference = reference()): {
  service: BagLearningV2Service;
  repo: InMemoryReferenceRepository;
  signals: InMemoryReferenceSignalRepository;
  proposals: RecordingBagProposals;
  metaPool: InMemoryUnitOfWork;
  reviewPool: InMemoryUnitOfWork;
} {
  let counter = 0;
  const signals = new InMemoryReferenceSignalRepository();
  const repo = new InMemoryReferenceRepository(signals);
  repo.seed({ id: 'ref-1', reference: seed, revision: 1, createdAt: '2026-01-01T00:00:00.000Z' });
  const proposals = new RecordingBagProposals();
  const metaPool = new InMemoryUnitOfWork();
  const reviewPool = new InMemoryUnitOfWork();
  const deps: AppDeps = {
    clock: { now: () => new Date('2026-01-20T12:00:00.000Z') },
    ids: {
      next: () => {
        counter += 1;
        return `00000000-0000-4000-8000-${String(counter).padStart(12, '0')}`;
      },
    },
    uow: reviewPool,
    events: new RecordingEventSink(),
    toggles: new StaticToggles(),
    settings: new StaticSettings(),
    logger: newRecordingLogger(),
  };
  const service = new BagLearningV2Service(deps, {
    metaPool,
    references: repo,
    outcomes: repo.outcomesPort(),
    weights: repo.weightsPort(),
    proposals,
  });
  return { service, repo, signals, proposals, metaPool, reviewPool };
}

const outcome = {
  referenceId: 'ref-1',
  prId: 'org/repo#1',
  signal: 'ci' as const,
  outcome: 1 as const,
  policyBundleRuleIds: [] as string[],
};

describe('BagLearningV2Service recordOutcome', () => {
  it('writes the signal row, the learning columns and the history entry in one meta transaction', async () => {
    const s = setup();
    const result = await s.service.recordOutcome(ctx, outcome);
    expect(result.ok && result.value.applied).toBe(true);
    expect(result.ok && result.value.weight).toBeGreaterThan(0.5);
    expect(s.metaPool.commits).toBe(1);
    expect(s.reviewPool.commits).toBe(0);
    expect(s.repo.writes).toEqual([]);
    expect(s.repo.learningWrites).toEqual(['learn:ref-1']);
    expect(s.signals.rows).toHaveLength(1);
    expect(s.signals.rows[0]).toMatchObject({
      kind: 'run_outcome',
      ref: 'org/repo#1',
      applied: true,
    });
    expect(s.repo.historyFor('ref-1').map((entry) => entry.note)).toEqual(['signal: run_outcome']);
    expect(s.repo.outcomeCount('ref-1')).toBe(1);
  });

  it('lowers the weight when a ci outcome is zero', async () => {
    const s = setup();
    const failed = await s.service.recordOutcome(ctx, { ...outcome, outcome: 0 });
    expect(failed.ok && failed.value.applied).toBe(true);
    expect(failed.ok && failed.value.weight).toBeLessThan(0.5);
  });

  it('treats a repeated outcome for the same pull request as a no-op', async () => {
    const s = setup();
    await s.service.recordOutcome(ctx, outcome);
    const again = await s.service.recordOutcome(ctx, outcome);
    expect(again.ok && again.value).toMatchObject({ applied: false, reason: 'duplicate_outcome' });
    expect(s.signals.rows).toHaveLength(1);
    expect(s.repo.outcomeCount('ref-1')).toBe(1);
  });

  it('treats the agent judging itself as a no-op', async () => {
    const s = setup();
    const result = await s.service.recordOutcome(ctx, { ...outcome, signal: 'self_judgement' });
    expect(result.ok && result.value).toMatchObject({
      applied: false,
      reason: 'self_judgement',
      weight: 0.5,
    });
    expect(s.signals.rows).toHaveLength(0);
    expect(s.metaPool.commits).toBe(1);
    expect(s.repo.learningWrites).toEqual([]);
  });

  it('does not move a locked reference or evidence already enforced by policy', async () => {
    const locked = setup();
    locked.repo.lockT1('ref-1');
    const lockedResult = await locked.service.recordOutcome(ctx, outcome);
    expect(lockedResult.ok && lockedResult.value).toMatchObject({
      applied: false,
      reason: 'locked_t1',
    });

    const policy = setup();
    const policyResult = await policy.service.recordOutcome(ctx, {
      ...outcome,
      policyBundleRuleIds: ['rule-1'],
    });
    expect(policyResult.ok && policyResult.value).toMatchObject({
      applied: false,
      reason: 'blocked_by_policy',
    });
    expect(policy.signals.rows).toHaveLength(0);
  });

  it('leaves no signal row when the history write fails', async () => {
    const s = setup();
    s.repo.failHistoryWrite = true;
    const result = await s.service.recordOutcome(ctx, outcome);
    expect(result.ok).toBe(false);
    expect(s.signals.rows).toHaveLength(0);
    expect(s.repo.outcomeCount('ref-1')).toBe(0);
  });

  it('returns not_found for an unknown reference', async () => {
    const s = setup();
    const result = await s.service.recordOutcome(ctx, { ...outcome, referenceId: 'missing' });
    expect(!result.ok && result.error.code).toBe('not_found');
  });

  it('creates a maintainer flag proposal with no weight field after the meta commit', async () => {
    const s = setup(reference({ layer: 'public', weight: 0.1 }));
    s.repo.setLowStreak('ref-1', 9);
    const result = await s.service.recordOutcome(ctx, outcome);
    expect(result.ok && result.value).toMatchObject({ applied: true, proposalCreated: true });
    expect(s.proposals.created).toHaveLength(1);
    expect(s.proposals.created[0]?.kind).toBe('maintainer_flag');
    expect(JSON.stringify(s.proposals.created[0]?.payload)).not.toMatch(/weight/i);
    expect(s.metaPool.commits).toBe(1);
  });

  it('keeps the signal row and reports proposalCreated false when the proposal cannot be created, then retries', async () => {
    const s = setup(reference({ layer: 'public', weight: 0.1 }));
    s.repo.setLowStreak('ref-1', 9);
    s.proposals.failNext = true;
    const first = await s.service.recordOutcome(ctx, outcome);
    expect(first.ok && first.value).toMatchObject({ applied: true, proposalCreated: false });
    expect(s.signals.rows).toHaveLength(1);
    const second = await s.service.recordOutcome(ctx, { ...outcome, prId: 'org/repo#2' });
    expect(second.ok && second.value.proposalCreated).toBe(true);
    expect(s.proposals.created).toHaveLength(1);
  });
});

describe('BagLearningV2Service exploration and recalibration', () => {
  const candidate: BagCandidate = {
    refId: 'ref-9',
    weight: 0.4,
    n: 0,
    tokens: 10,
    relevant: true,
    confirmed: true,
  };
  const input = {
    workItemId: 'work-1',
    scope: { locked: false, highRisk: false },
    candidates: [candidate],
    selectedIds: [],
    t: 10,
  };

  it('returns null when the scope is locked or high risk', async () => {
    const s = setup();
    const locked = await s.service.selectExplorationReference(ctx, {
      ...input,
      scope: { locked: true, highRisk: false },
    });
    expect(locked.ok && locked.value).toBeNull();
    const risky = await s.service.selectExplorationReference(ctx, {
      ...input,
      scope: { locked: false, highRisk: true },
    });
    expect(risky.ok && risky.value).toBeNull();
  });

  it('picks an unseen confirmed relevant candidate that fits the slot', async () => {
    const s = setup();
    const picked = await s.service.selectExplorationReference(ctx, input);
    expect(picked.ok && picked.value?.refId).toBe('ref-9');
  });

  it('proposes no half-life change without enough data', async () => {
    const s = setup();
    const result = await s.service.proposeHalfLifeRecalibration(ctx, 'team');
    expect(result.ok && result.value).toBeNull();
    expect(s.proposals.created).toHaveLength(0);
  });
});
