// SPDX-License-Identifier: Apache-2.0
// Queue ordering and admission limits for implementation runs and intakes.

import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';

import type { WorkItem } from './work-item';

/**
 * Default queue order: priority ascending as plain text (items without a priority last), then
 * oldest created time first, then stable work item id when priority and created time tie.
 */
export const QUEUE_ORDER_KEYS = ['priority', 'createdAt', 'id'] as const;

export type QueueOrderKey = (typeof QUEUE_ORDER_KEYS)[number];

export type QueueLimits = {
  readonly reviewCapacityLimit: number;
  readonly maxConcurrent: number;
  readonly maxConcurrentPerRepo: number;
};

export const DEFAULT_QUEUE_LIMITS: QueueLimits = {
  reviewCapacityLimit: 3,
  maxConcurrent: 2,
  maxConcurrentPerRepo: 1,
};

export type AdmissionDenialReason = 'review_capacity' | 'global_concurrency' | 'repo_concurrency';

export type AdmissionDenial = {
  readonly allowed: false;
  readonly reason: AdmissionDenialReason;
};

export type AdmissionAllowed = {
  readonly allowed: true;
};

export type AdmissionResult = AdmissionAllowed | AdmissionDenial;

export type QueueAdmissionSnapshot = {
  readonly awaitingMyReviewCount: number;
  readonly runningImplementationRuns: number;
  readonly runningRunsOnRepo: number;
  readonly limits: QueueLimits;
};

/**
 * Compares optional text with null last. Priority values are compared as plain text, so they
 * must sort lexicographically in the intended order (for example "1-high" before "2-low").
 */
function compareNullableText(left: string | null, right: string | null): number {
  if (left === null && right === null) {
    return 0;
  }
  if (left === null) {
    return 1;
  }
  if (right === null) {
    return -1;
  }
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}

function compareWorkItemsForQueue(left: WorkItem, right: WorkItem): number {
  const byPriority = compareNullableText(left.priority, right.priority);
  if (byPriority !== 0) {
    return byPriority;
  }
  const byCreated = left.createdAt.getTime() - right.createdAt.getTime();
  if (byCreated !== 0) {
    return byCreated;
  }
  if (left.id < right.id) {
    return -1;
  }
  if (left.id > right.id) {
    return 1;
  }
  return 0;
}

/** Validates queue limit settings; non-integer or negative values fail closed. */
export function validateQueueLimits(limits: QueueLimits): Result<QueueLimits, AppError> {
  for (const [key, value] of Object.entries(limits) as ReadonlyArray<[keyof QueueLimits, number]>) {
    if (!Number.isInteger(value) || value < 0) {
      return err(appError('validation_failed', `${key} must be a non-negative integer`));
    }
  }
  return ok(limits);
}

/** Sorts queue candidates by priority, then created time, then id. */
export function orderQueue(items: readonly WorkItem[]): readonly WorkItem[] {
  return [...items].sort(compareWorkItemsForQueue);
}

function deny(reason: AdmissionDenialReason): AdmissionDenial {
  return { allowed: false, reason };
}

function validateAdmissionCounts(
  snapshot: Pick<
    QueueAdmissionSnapshot,
    'awaitingMyReviewCount' | 'runningImplementationRuns' | 'runningRunsOnRepo'
  >,
): Result<void, AppError> {
  const fields: ReadonlyArray<
    [
      keyof Pick<
        QueueAdmissionSnapshot,
        'awaitingMyReviewCount' | 'runningImplementationRuns' | 'runningRunsOnRepo'
      >,
      number,
    ]
  > = [
    ['awaitingMyReviewCount', snapshot.awaitingMyReviewCount],
    ['runningImplementationRuns', snapshot.runningImplementationRuns],
    ['runningRunsOnRepo', snapshot.runningRunsOnRepo],
  ];
  for (const [key, value] of fields) {
    if (!Number.isInteger(value) || value < 0) {
      return err(appError('validation_failed', `${key} must be a non-negative integer`));
    }
  }
  return ok(undefined);
}

function validateAdmissionSnapshot(snapshot: QueueAdmissionSnapshot): Result<void, AppError> {
  const limits = validateQueueLimits(snapshot.limits);
  if (!limits.ok) {
    return limits;
  }
  return validateAdmissionCounts(snapshot);
}

/**
 * Returns whether a new implementation run may start under configured limits. Reaching a limit
 * (count >= limit) denies the run. When several limits are reached, the reason follows the check
 * order: review capacity, then global concurrency, then per-repo concurrency.
 */
export function canStartImplementationRun(
  snapshot: QueueAdmissionSnapshot,
): Result<AdmissionResult, AppError> {
  const validation = validateAdmissionSnapshot(snapshot);
  if (!validation.ok) {
    return validation;
  }
  const { reviewCapacityLimit, maxConcurrent, maxConcurrentPerRepo } = snapshot.limits;
  if (snapshot.awaitingMyReviewCount >= reviewCapacityLimit) {
    return ok(deny('review_capacity'));
  }
  if (snapshot.runningImplementationRuns >= maxConcurrent) {
    return ok(deny('global_concurrency'));
  }
  if (snapshot.runningRunsOnRepo >= maxConcurrentPerRepo) {
    return ok(deny('repo_concurrency'));
  }
  return ok({ allowed: true });
}

/** Returns whether a new intake may start; ignores awaiting-review pressure. */
export function canStartIntake(
  snapshot: QueueAdmissionSnapshot,
): Result<AdmissionResult, AppError> {
  const validation = validateAdmissionSnapshot(snapshot);
  if (!validation.ok) {
    return validation;
  }
  const { maxConcurrent, maxConcurrentPerRepo } = snapshot.limits;
  if (snapshot.runningImplementationRuns >= maxConcurrent) {
    return ok(deny('global_concurrency'));
  }
  if (snapshot.runningRunsOnRepo >= maxConcurrentPerRepo) {
    return ok(deny('repo_concurrency'));
  }
  return ok({ allowed: true });
}
