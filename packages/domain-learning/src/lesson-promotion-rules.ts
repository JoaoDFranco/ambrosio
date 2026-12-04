// SPDX-License-Identifier: Apache-2.0
// Lesson promotion rules: a lesson needs independent evidence before it can be promoted, and
// unpromoted lessons expire. Everything here only proposes; accepting a lesson needs review.

import type { LessonCandidateV2, Uuid } from '@ambrosio/schemas';

export const LESSON_EXPIRY_DAYS = 90;
export const LESSON_MIN_POSITIVE_WORK_ITEMS = 2;

const MS_PER_DAY = 86_400_000;

export type LessonObservation = {
  readonly workItemId: Uuid;
  readonly positive: boolean;
  readonly fromRetry: boolean;
};

function withId(ids: readonly Uuid[], id: Uuid): readonly Uuid[] {
  return ids.includes(id) ? ids : [...ids, id];
}

/** Records one observation; repeating a work item never adds a distinct id. */
export function addObservation(
  candidate: LessonCandidateV2,
  observation: LessonObservation,
): LessonCandidateV2 {
  return {
    ...candidate,
    workItemIds: [...withId(candidate.workItemIds, observation.workItemId)],
    positiveWorkItemIds: observation.positive
      ? [...withId(candidate.positiveWorkItemIds, observation.workItemId)]
      : [...candidate.positiveWorkItemIds],
    fromRetry: candidate.fromRetry || observation.fromRetry,
  };
}

/** Eligible with two distinct positive work items, or after passing a held-out evaluation. */
export function isPromotionEligible(candidate: LessonCandidateV2): boolean {
  if (candidate.status !== 'open') {
    return false;
  }
  return (
    new Set(candidate.positiveWorkItemIds).size >= LESSON_MIN_POSITIVE_WORK_ITEMS ||
    candidate.passedHeldOutEval
  );
}

/** Archives an unpromoted candidate after the expiry window and keeps its counts. */
export function archiveIfExpired(candidate: LessonCandidateV2, now: Date): LessonCandidateV2 {
  if (candidate.status !== 'open') {
    return candidate;
  }
  const created = Date.parse(candidate.createdAt);
  if (Number.isNaN(created)) {
    return { ...candidate, status: 'archived' };
  }
  if (now.getTime() - created < LESSON_EXPIRY_DAYS * MS_PER_DAY) {
    return candidate;
  }
  return { ...candidate, status: 'archived' };
}

export type RunStep = {
  readonly query: string;
  readonly outcome: 'failed' | 'rejected' | 'passed';
  readonly independentCheck: boolean;
  readonly reason?: string;
};

export type RunRecord = {
  readonly steps: readonly RunStep[];
  readonly runId: string;
  readonly workItemId: string;
};

export type RunCorrectionProposal = {
  readonly kind: 'query-example' | 'pitfall';
  readonly runId: string;
  readonly workItemId: string;
  readonly failedQuery: string;
  readonly correctedQuery: string;
  readonly reason: string | null;
  readonly requiresReview: true;
};

/**
 * Turns a failed or rejected query followed by an independently checked passing revision into
 * a query example and a pitfall. Evidence is the run record only.
 */
export function extractRunCorrectionProposals(run: RunRecord): readonly RunCorrectionProposal[] {
  const proposals: RunCorrectionProposal[] = [];
  let failure: RunStep | null = null;
  for (const step of run.steps) {
    if (step.outcome === 'failed' || step.outcome === 'rejected') {
      failure = step;
      continue;
    }
    if (failure === null || !step.independentCheck) {
      continue;
    }
    const shared = {
      runId: run.runId,
      workItemId: run.workItemId,
      failedQuery: failure.query,
      correctedQuery: step.query,
      reason: failure.reason ?? null,
      requiresReview: true,
    } as const;
    proposals.push({ kind: 'query-example', ...shared }, { kind: 'pitfall', ...shared });
    failure = null;
  }
  return proposals;
}
