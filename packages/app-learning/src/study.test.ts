// SPDX-License-Identifier: Apache-2.0
import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import {
  InMemoryUnitOfWork,
  RecordingEventSink,
  StaticSettings,
  StaticToggles,
  newRecordingLogger,
} from '@ambrosio/app-kit/testing';
import { describe, expect, it } from 'vitest';

import type { LearningPorts } from './ports/learning';
import { StudyService } from './study';
import {
  FakeLearningSources,
  FakeModelJobs,
  InMemoryLearningRepository,
  RecordingProposalSink,
} from './testing/learning-fakes';

const ctx: UseCaseContext = {
  actor: 'human:test.user',
  workspaceId: '22222222-2222-4222-8222-222222222222',
  requestId: '33333333-3333-4333-8333-333333333333',
};

function buildDeps(): AppDeps {
  return {
    clock: { now: () => new Date('2026-01-01T12:00:00.000Z') },
    ids: {
      next: () => '00000000-0000-4000-8000-000000000001',
    },
    uow: new InMemoryUnitOfWork(),
    events: new RecordingEventSink(),
    settings: new StaticSettings(),
    toggles: new StaticToggles(),
    logger: newRecordingLogger(),
  };
}

function buildStudyPorts(overrides: Partial<LearningPorts> = {}): {
  ports: LearningPorts;
  sources: FakeLearningSources;
} {
  const repo = new InMemoryLearningRepository();
  repo.seedTopic({
    id: 'topic-1',
    name: 'Scala',
    parentId: null,
    level: null,
    evidence: [],
  });
  const sources = new FakeLearningSources();
  sources.setStudyCandidates([
    {
      topicId: 'topic-1',
      resourceKind: 'book',
      ref: 'scala-book',
      reason: 'Review signals mention implicits',
    },
    {
      topicId: 'topic-1',
      resourceKind: 'slab',
      ref: 'slab/scala',
      reason: 'Internal doc on implicits',
    },
  ]);
  sources.setReviewSignals([
    {
      topicId: 'topic-1',
      kind: 'question',
      subject: 'implicits',
      pullRequestRef: 'pr-1',
    },
  ]);
  const ports: LearningPorts = {
    repo,
    sources,
    proposals: new RecordingProposalSink(),
    modelJobs: new FakeModelJobs(),
    ...overrides,
  };
  return { ports, sources };
}

describe('StudyService recommend', () => {
  it('recommendations carry reasons and exclude slab sources when internal search is not configured', async () => {
    const { ports, sources } = buildStudyPorts();
    sources.setInternalSearchConfigured(false);
    const service = new StudyService(buildDeps(), ports);
    const items = await service.recommend(ctx);
    expect(items.ok).toBe(true);
    if (!items.ok) {
      return;
    }
    expect(items.value.every((item) => item.reason.trim().length > 0)).toBe(true);
    expect(items.value.some((item) => item.resourceKind === 'slab')).toBe(false);
  });

  it('calling recommend twice does not duplicate topic and reference suggestions', async () => {
    const repo = new InMemoryLearningRepository();
    repo.seedTopic({ id: 'topic-1', name: 'Scala', parentId: null, level: null, evidence: [] });
    const { ports, sources } = buildStudyPorts({ repo });
    sources.setInternalSearchConfigured(true);
    let n = 0;
    const deps: AppDeps = {
      ...buildDeps(),
      ids: {
        next: () => {
          n += 1;
          return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
        },
      },
    };
    const service = new StudyService(deps, ports);
    const first = await service.recommend(ctx);
    const second = await service.recommend(ctx);
    expect(first.ok && second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(first.value.length).toBeGreaterThan(0);
      expect(second.value).toHaveLength(0);
    }
    expect(repo.allStudyItems()).toHaveLength(first.ok ? first.value.length : -1);
  });
});

describe('StudyService transitions and topic level', () => {
  it('transition from suggested to done returns conflict, and only setTopicLevel changes a topic level', async () => {
    const { ports } = buildStudyPorts();
    const service = new StudyService(buildDeps(), ports);
    const recommended = await service.recommend(ctx);
    expect(recommended.ok).toBe(true);
    if (!recommended.ok || recommended.value.length === 0) {
      return;
    }
    const itemId = recommended.value[0]?.id ?? '';
    const directDone = await service.transitionItem(ctx, itemId, 'done');
    expect(directDone.ok).toBe(false);
    if (!directDone.ok) {
      expect(directDone.error.code).toBe('conflict');
    }

    const topicsBefore = await service.listTopics(ctx);
    expect(topicsBefore.ok).toBe(true);
    if (topicsBefore.ok) {
      expect(topicsBefore.value[0]?.level).toBeNull();
    }
    const leveled = await service.setTopicLevel(ctx, 'topic-1', 3);
    expect(leveled.ok).toBe(true);
    const topicsAfter = await service.listTopics(ctx);
    expect(topicsAfter.ok).toBe(true);
    if (topicsAfter.ok) {
      expect(topicsAfter.value[0]?.level).toBe(3);
    }
  });

  it('setTopicLevel rejects a non-human actor with forbidden', async () => {
    const { ports } = buildStudyPorts();
    const service = new StudyService(buildDeps(), ports);
    const agentCtx: UseCaseContext = { ...ctx, actor: 'agent.study' };
    const result = await service.setTopicLevel(agentCtx, 'topic-1', 2);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('forbidden');
    }
  });

  it.each(['system', 'job.worker', 'run:018f1234', 'test.actor', 'human:', ''])(
    'setTopicLevel treats actor %j as not human and returns forbidden',
    async (actor) => {
      const { ports } = buildStudyPorts();
      const service = new StudyService(buildDeps(), ports);
      const result = await service.setTopicLevel({ ...ctx, actor }, 'topic-1', 2);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe('forbidden');
      }
      const topics = await service.listTopics(ctx);
      if (topics.ok) {
        expect(topics.value[0]?.level).toBeNull();
      }
    },
  );

  it('recordEvidence aggregates review signals onto topics', async () => {
    const { ports } = buildStudyPorts();
    const service = new StudyService(buildDeps(), ports);
    const updated = await service.recordEvidence(ctx, [
      {
        topicId: 'topic-1',
        kind: 'question',
        subject: 'implicits',
        pullRequestRef: 'pr-2',
      },
    ]);
    expect(updated.ok).toBe(true);
    if (updated.ok) {
      expect(updated.value[0]?.evidence.length).toBeGreaterThan(0);
    }
  });

  it('legal transition chain to done submits a literature-note proposal', async () => {
    const proposals = new RecordingProposalSink();
    const { ports } = buildStudyPorts({ proposals });
    const service = new StudyService(buildDeps(), ports);
    const recommended = await service.recommend(ctx);
    expect(recommended.ok).toBe(true);
    if (!recommended.ok || recommended.value.length === 0) {
      return;
    }
    const itemId = recommended.value[0]?.id ?? '';
    expect((await service.transitionItem(ctx, itemId, 'accepted')).ok).toBe(true);
    expect((await service.transitionItem(ctx, itemId, 'in_progress')).ok).toBe(true);
    const done = await service.transitionItem(ctx, itemId, 'done');
    expect(done.ok).toBe(true);
    expect(proposals.submissions).toHaveLength(1);
    expect(proposals.submissions[0]?.origin).toBe('machine');
  });
});
