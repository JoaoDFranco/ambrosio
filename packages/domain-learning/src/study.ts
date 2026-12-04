// SPDX-License-Identifier: Apache-2.0
// Study planner: topic hierarchy, evidence, recommendations and item transitions.

import { appError, assertNever, err, ok, type AppError, type Result } from '@ambrosio/kernel';

export const RESOURCE_KINDS = ['brain', 'slab', 'book', 'paper', 'course', 'code'] as const;
export type ResourceKind = (typeof RESOURCE_KINDS)[number];

/** Must equal the stored status check. */
export const STUDY_ITEM_STATUSES = [
  'suggested',
  'accepted',
  'in_progress',
  'done',
  'dismissed',
] as const;
export type StudyItemStatus = (typeof STUDY_ITEM_STATUSES)[number];

/** Default chosen: self-assessed five-step scale. */
export const TOPIC_LEVELS = [1, 2, 3, 4, 5] as const;
export type TopicLevel = (typeof TOPIC_LEVELS)[number];

const TOPIC_LEVEL_SET: ReadonlySet<number> = new Set(TOPIC_LEVELS);
const RESOURCE_KIND_ORDER: ReadonlyMap<ResourceKind, number> = new Map(
  RESOURCE_KINDS.map((kind, index) => [kind, index]),
);

export type TopicEvidence = {
  readonly phrase: string;
  readonly pullRequestRefs: readonly string[];
};

export type LearningTopic = {
  readonly id: string;
  readonly name: string;
  readonly parentId: string | null;
  readonly level: TopicLevel | null;
  readonly evidence: readonly TopicEvidence[];
};

export type StudyItem = {
  readonly id: string;
  readonly topicId: string;
  readonly resourceKind: ResourceKind;
  readonly ref: string;
  readonly reason: string;
  readonly status: StudyItemStatus;
};

export type ReviewSignal = {
  readonly topicId: string;
  readonly kind: string;
  readonly subject: string;
  readonly pullRequestRef: string;
};

export type StudyCandidate = {
  readonly topicId: string;
  readonly resourceKind: ResourceKind;
  readonly ref: string;
  readonly reason: string;
};

export type TopicActor = {
  readonly kind: 'human' | 'agent';
};

function topicById(topics: readonly LearningTopic[]): ReadonlyMap<string, LearningTopic> {
  return new Map(topics.map((topic) => [topic.id, topic]));
}

/** Validates topic parent links and rejects cycles. */
export function validateTopicHierarchy(
  topics: readonly LearningTopic[],
): Result<readonly LearningTopic[], AppError> {
  const byId = topicById(topics);
  const issues: string[] = [];
  for (const topic of topics) {
    if (topic.parentId === topic.id) {
      issues.push(`topic ${topic.id} cannot be its own parent`);
    }
    if (topic.parentId !== null && !byId.has(topic.parentId)) {
      issues.push(`topic ${topic.id} has dangling parent ${topic.parentId}`);
    }
  }
  if (issues.length === 0) {
    const visiting = new Set<string>();
    const visited = new Set<string>();
    const detectCycle = (id: string): boolean => {
      if (visited.has(id)) {
        return false;
      }
      if (visiting.has(id)) {
        return true;
      }
      visiting.add(id);
      const topic = byId.get(id);
      if (topic?.parentId !== null && topic?.parentId !== undefined) {
        if (detectCycle(topic.parentId)) {
          return true;
        }
      }
      visiting.delete(id);
      visited.add(id);
      return false;
    };
    for (const topic of topics) {
      if (detectCycle(topic.id)) {
        issues.push('topic parent graph contains a cycle');
        break;
      }
    }
  }
  if (issues.length > 0) {
    return err(
      appError('validation_failed', 'topic hierarchy validation failed', { issues: [...issues] }),
    );
  }
  return ok(topics);
}

/** Sets a topic level; only a human actor may change self-assessed levels. */
export function setTopicLevel(
  topic: LearningTopic,
  level: TopicLevel,
  actor: TopicActor,
): Result<LearningTopic, AppError> {
  if (actor.kind !== 'human') {
    return err(appError('forbidden', 'only a human may set topic level'));
  }
  if (!TOPIC_LEVEL_SET.has(level)) {
    return err(appError('validation_failed', 'level must be on the topic scale'));
  }
  return ok({ ...topic, level });
}

function evidenceKey(signal: ReviewSignal): string {
  return `${signal.kind}\0${signal.subject}`;
}

function formatEvidencePhrase(kind: string, subject: string, count: number): string {
  const noun = count === 1 ? 'PR' : 'PRs';
  return `${kind} about ${subject} in ${count} ${noun}`;
}

function parseEvidencePhrase(
  phrase: string,
): { readonly kind: string; readonly subject: string } | null {
  const match = /^(.+) about (.+) in \d+ PRs?$/.exec(phrase);
  if (match === null || match[1] === undefined || match[2] === undefined) {
    return null;
  }
  return { kind: match[1], subject: match[2] };
}

/** Aggregates review signals into evidence phrases without changing the topic level. */
export function recordTopicEvidence(
  topic: LearningTopic,
  signals: readonly ReviewSignal[],
): LearningTopic {
  const grouped = new Map<string, Set<string>>();
  for (const entry of topic.evidence) {
    const parsed = parseEvidencePhrase(entry.phrase);
    if (parsed === null) {
      continue;
    }
    const key = evidenceKey({
      topicId: topic.id,
      kind: parsed.kind,
      subject: parsed.subject,
      pullRequestRef: '',
    });
    let refs = grouped.get(key);
    if (refs === undefined) {
      refs = new Set<string>();
      grouped.set(key, refs);
    }
    for (const pullRequestRef of entry.pullRequestRefs) {
      refs.add(pullRequestRef);
    }
  }
  for (const signal of signals) {
    if (signal.topicId !== topic.id) {
      continue;
    }
    const key = evidenceKey(signal);
    let refs = grouped.get(key);
    if (refs === undefined) {
      refs = new Set<string>();
      grouped.set(key, refs);
    }
    refs.add(signal.pullRequestRef);
  }
  const evidence: TopicEvidence[] = [];
  const sortedKeys = [...grouped.keys()].sort((left, right) => left.localeCompare(right));
  for (const key of sortedKeys) {
    const [kind, subject] = key.split('\0');
    const refs = grouped.get(key);
    if (kind === undefined || subject === undefined || refs === undefined) {
      continue;
    }
    const pullRequestRefs = [...refs].sort((left, right) => left.localeCompare(right));
    evidence.push({
      phrase: formatEvidencePhrase(kind, subject, pullRequestRefs.length),
      pullRequestRefs,
    });
  }
  return { ...topic, evidence, level: topic.level };
}

export type RecommendStudyItemsOptions = {
  readonly internalSearchConfigured: boolean;
  readonly newId: { next(): string };
};

function signalCountForTopic(topicId: string, signals: readonly ReviewSignal[]): number {
  let count = 0;
  for (const signal of signals) {
    if (signal.topicId === topicId) {
      count += 1;
    }
  }
  return count;
}

function candidateRankKey(
  topicId: string,
  candidate: StudyCandidate,
  signals: readonly ReviewSignal[],
): readonly [number, number, string] {
  const signalCount = signalCountForTopic(topicId, signals);
  const kindOrder = RESOURCE_KIND_ORDER.get(candidate.resourceKind) ?? 0;
  return [-signalCount, kindOrder, candidate.ref] as const;
}

/** Builds ranked study suggestions from candidates and review signals. */
export function recommendStudyItems(
  topics: readonly LearningTopic[],
  signals: readonly ReviewSignal[],
  candidates: readonly StudyCandidate[],
  options: RecommendStudyItemsOptions,
): Result<StudyItem[], AppError> {
  const topicIds = new Set(topics.map((topic) => topic.id));
  for (const candidate of candidates) {
    if (candidate.reason.trim().length === 0) {
      return err(appError('validation_failed', 'every recommendation requires a reason'));
    }
    if (!topicIds.has(candidate.topicId)) {
      return err(appError('validation_failed', `unknown topic ${candidate.topicId}`));
    }
  }

  const seen = new Set<string>();
  const filtered: StudyCandidate[] = [];
  for (const candidate of candidates) {
    if (!options.internalSearchConfigured && candidate.resourceKind === 'slab') {
      continue;
    }
    const dedupeKey = `${candidate.topicId}\0${candidate.ref}`;
    if (seen.has(dedupeKey)) {
      continue;
    }
    seen.add(dedupeKey);
    filtered.push(candidate);
  }

  const sorted = [...filtered].sort((left, right) => {
    const leftKey = candidateRankKey(left.topicId, left, signals);
    const rightKey = candidateRankKey(right.topicId, right, signals);
    for (let index = 0; index < leftKey.length; index += 1) {
      const leftValue = leftKey[index];
      const rightValue = rightKey[index];
      if (leftValue !== rightValue) {
        if (typeof leftValue === 'number' && typeof rightValue === 'number') {
          return leftValue - rightValue;
        }
        return String(leftValue).localeCompare(String(rightValue));
      }
    }
    return left.topicId.localeCompare(right.topicId);
  });

  const items: StudyItem[] = sorted.map((candidate) => ({
    id: options.newId.next(),
    topicId: candidate.topicId,
    resourceKind: candidate.resourceKind,
    ref: candidate.ref,
    reason: candidate.reason,
    status: 'suggested',
  }));
  return ok(items);
}

const LEGAL_TRANSITIONS: Record<StudyItemStatus, readonly StudyItemStatus[]> = {
  suggested: ['accepted', 'dismissed'],
  accepted: ['in_progress'],
  in_progress: ['done'],
  done: [],
  dismissed: [],
};

function allowedTransitions(from: StudyItemStatus): readonly StudyItemStatus[] {
  switch (from) {
    case 'suggested':
      return LEGAL_TRANSITIONS.suggested;
    case 'accepted':
      return LEGAL_TRANSITIONS.accepted;
    case 'in_progress':
      return LEGAL_TRANSITIONS.in_progress;
    case 'done':
      return LEGAL_TRANSITIONS.done;
    case 'dismissed':
      return LEGAL_TRANSITIONS.dismissed;
    default:
      return assertNever(from);
  }
}

/** Applies an allowed study item status transition. */
export function transitionStudyItem(
  item: StudyItem,
  to: StudyItemStatus,
): Result<StudyItem, AppError> {
  const allowed = allowedTransitions(item.status);
  if (!allowed.includes(to)) {
    return err(appError('conflict', `cannot transition from ${item.status} to ${to}`));
  }
  return ok({ ...item, status: to });
}

export type LiteratureNoteIntent = {
  readonly kind: 'ku_create';
  readonly topicId: string;
  readonly resourceKind: ResourceKind;
  readonly ref: string;
  readonly reason: string;
};

/** Returns a literature-note proposal intent for a completed study item (never a direct unit write). */
export function literatureNoteIntent(item: StudyItem): Result<LiteratureNoteIntent, AppError> {
  if (item.status !== 'done') {
    return err(
      appError('precondition_failed', 'literature note intent requires a done study item'),
    );
  }
  return ok({
    kind: 'ku_create',
    topicId: item.topicId,
    resourceKind: item.resourceKind,
    ref: item.ref,
    reason: item.reason,
  });
}
