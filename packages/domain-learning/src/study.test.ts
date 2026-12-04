// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import {
  literatureNoteIntent,
  recommendStudyItems,
  recordTopicEvidence,
  setTopicLevel,
  transitionStudyItem,
  validateTopicHierarchy,
  type LearningTopic,
  type StudyCandidate,
  type StudyItem,
} from './study';

function sequentialIds(): { next(): string } {
  let counter = 0;
  return {
    next(): string {
      counter += 1;
      return `00000000-0000-4000-8000-${String(counter).padStart(12, '0')}`;
    },
  };
}

function baseTopic(overrides: Partial<LearningTopic> = {}): LearningTopic {
  return {
    id: 'topic-scala',
    name: 'Scala',
    parentId: null,
    level: null,
    evidence: [],
    ...overrides,
  };
}

describe('validateTopicHierarchy', () => {
  it('rejects self-parent links, dangling parents and cycles', () => {
    const selfParent = validateTopicHierarchy([baseTopic({ parentId: 'topic-scala' })]);
    expect(selfParent.ok).toBe(false);

    const dangling = validateTopicHierarchy([baseTopic({ parentId: 'missing' })]);
    expect(dangling.ok).toBe(false);

    const cycle = validateTopicHierarchy([
      baseTopic({ id: 'a', parentId: 'b' }),
      baseTopic({ id: 'b', parentId: 'a' }),
    ]);
    expect(cycle.ok).toBe(false);
  });
});

describe('setTopicLevel and recordTopicEvidence', () => {
  it('allows only a human to set level and leaves level unchanged when recording evidence', () => {
    const topic = baseTopic();
    const agentSet = setTopicLevel(topic, 3, { kind: 'agent' });
    expect(agentSet.ok).toBe(false);
    if (!agentSet.ok) {
      expect(agentSet.error.code).toBe('forbidden');
    }

    const humanSet = setTopicLevel(topic, 4, { kind: 'human' });
    expect(humanSet.ok).toBe(true);

    const withEvidence = recordTopicEvidence(topic, [
      {
        topicId: 'topic-scala',
        kind: 'asked why',
        subject: 'Scala implicits',
        pullRequestRef: 'pr-1',
      },
      {
        topicId: 'topic-scala',
        kind: 'asked why',
        subject: 'Scala implicits',
        pullRequestRef: 'pr-2',
      },
      {
        topicId: 'topic-scala',
        kind: 'asked why',
        subject: 'Scala implicits',
        pullRequestRef: 'pr-1',
      },
      {
        topicId: 'topic-scala',
        kind: 'asked why',
        subject: 'Scala implicits',
        pullRequestRef: 'pr-3',
      },
    ]);
    expect(withEvidence.level).toBeNull();
    expect(withEvidence.evidence).toEqual([
      {
        phrase: 'asked why about Scala implicits in 3 PRs',
        pullRequestRefs: ['pr-1', 'pr-2', 'pr-3'],
      },
    ]);

    const merged = recordTopicEvidence(withEvidence, [
      {
        topicId: 'topic-scala',
        kind: 'flagged gap',
        subject: 'collections',
        pullRequestRef: 'pr-4',
      },
    ]);
    expect(merged.evidence).toEqual([
      {
        phrase: 'asked why about Scala implicits in 3 PRs',
        pullRequestRefs: ['pr-1', 'pr-2', 'pr-3'],
      },
      {
        phrase: 'flagged gap about collections in 1 PR',
        pullRequestRefs: ['pr-4'],
      },
    ]);
  });
});

describe('recommendStudyItems', () => {
  const topics = [baseTopic(), baseTopic({ id: 'topic-flink', name: 'Flink' })];

  it('requires a reason, removes duplicates and ranks deterministically', () => {
    const emptyReason = recommendStudyItems(
      topics,
      [],
      [{ topicId: 'topic-scala', resourceKind: 'book', ref: 'ref-a', reason: '  ' }],
      { internalSearchConfigured: false, newId: sequentialIds() },
    );
    expect(emptyReason.ok).toBe(false);

    const signals = [
      {
        topicId: 'topic-flink',
        kind: 'review',
        subject: 'windows',
        pullRequestRef: 'pr-9',
      },
      {
        topicId: 'topic-flink',
        kind: 'review',
        subject: 'windows',
        pullRequestRef: 'pr-8',
      },
    ];
    const candidates: StudyCandidate[] = [
      { topicId: 'topic-scala', resourceKind: 'paper', ref: 'z-ref', reason: 'gap in implicits' },
      { topicId: 'topic-scala', resourceKind: 'paper', ref: 'z-ref', reason: 'duplicate' },
      {
        topicId: 'topic-flink',
        resourceKind: 'book',
        ref: 'b-ref',
        reason: 'more window practice',
      },
      { topicId: 'topic-scala', resourceKind: 'brain', ref: 'a-ref', reason: 'brain gap' },
    ];
    const recommended = recommendStudyItems(topics, signals, candidates, {
      internalSearchConfigured: false,
      newId: sequentialIds(),
    });
    expect(recommended.ok).toBe(true);
    if (recommended.ok) {
      expect(recommended.value).toHaveLength(3);
      expect(recommended.value.every((item) => item.reason.trim().length > 0)).toBe(true);
      expect(recommended.value.every((item) => item.status === 'suggested')).toBe(true);
      expect(recommended.value.map((item) => item.topicId)).toEqual([
        'topic-flink',
        'topic-scala',
        'topic-scala',
      ]);
      expect(
        recommended.value.map((item) => ({
          topicId: item.topicId,
          ref: item.ref,
          reason: item.reason,
        })),
      ).toEqual([
        {
          topicId: 'topic-flink',
          ref: 'b-ref',
          reason: 'more window practice',
        },
        { topicId: 'topic-scala', ref: 'a-ref', reason: 'brain gap' },
        { topicId: 'topic-scala', ref: 'z-ref', reason: 'gap in implicits' },
      ]);
      expect(recommended.value.map((item) => item.id)).toEqual([
        '00000000-0000-4000-8000-000000000001',
        '00000000-0000-4000-8000-000000000002',
        '00000000-0000-4000-8000-000000000003',
      ]);
    }
  });

  it('excludes internal documentation unless a search source is configured', () => {
    const candidates: StudyCandidate[] = [
      { topicId: 'topic-scala', resourceKind: 'slab', ref: 'slab-page', reason: 'internal doc' },
      { topicId: 'topic-scala', resourceKind: 'book', ref: 'book-ref', reason: 'external' },
    ];
    const withoutSearch = recommendStudyItems(topics, [], candidates, {
      internalSearchConfigured: false,
      newId: sequentialIds(),
    });
    expect(withoutSearch.ok).toBe(true);
    if (withoutSearch.ok) {
      expect(withoutSearch.value.map((item) => item.resourceKind)).toEqual(['book']);
    }

    const withSearch = recommendStudyItems(topics, [], candidates, {
      internalSearchConfigured: true,
      newId: sequentialIds(),
    });
    expect(withSearch.ok).toBe(true);
    if (withSearch.ok) {
      expect(withSearch.value).toHaveLength(2);
    }
  });
});

describe('transitionStudyItem', () => {
  function item(status: StudyItem['status']): StudyItem {
    return {
      id: 'study-1',
      topicId: 'topic-scala',
      resourceKind: 'book',
      ref: 'ref',
      reason: 'reason',
      status,
    };
  }

  it('allows suggested to accepted or dismissed, then progress to done, and rejects other moves', () => {
    const suggested = item('suggested');
    const accepted = transitionStudyItem(suggested, 'accepted');
    expect(accepted.ok).toBe(true);
    const dismissed = transitionStudyItem(suggested, 'dismissed');
    expect(dismissed.ok).toBe(true);

    const fromDismissed = transitionStudyItem(item('dismissed'), 'accepted');
    expect(fromDismissed.ok).toBe(false);
    if (!fromDismissed.ok) {
      expect(fromDismissed.error.code).toBe('conflict');
    }

    let current = item('accepted');
    const inProgress = transitionStudyItem(current, 'in_progress');
    expect(inProgress.ok).toBe(true);
    if (inProgress.ok) {
      current = inProgress.value;
    }
    const done = transitionStudyItem(current, 'done');
    expect(done.ok).toBe(true);

    const fromDone = transitionStudyItem(item('done'), 'in_progress');
    expect(fromDone.ok).toBe(false);
    if (fromDone.ok) {
      return;
    }
    expect(fromDone.error.code).toBe('conflict');
  });
});

describe('literatureNoteIntent', () => {
  it('returns a ku_create intent only for done items', () => {
    const suggestedIntent = literatureNoteIntent({
      id: 's1',
      topicId: 'topic-scala',
      resourceKind: 'paper',
      ref: 'paper-ref',
      reason: 'deep dive',
      status: 'suggested',
    });
    expect(suggestedIntent.ok).toBe(false);

    const doneIntent = literatureNoteIntent({
      id: 's2',
      topicId: 'topic-scala',
      resourceKind: 'paper',
      ref: 'paper-ref',
      reason: 'deep dive',
      status: 'done',
    });
    expect(doneIntent.ok).toBe(true);
    if (doneIntent.ok) {
      expect(doneIntent.value.kind).toBe('ku_create');
    }
  });
});
