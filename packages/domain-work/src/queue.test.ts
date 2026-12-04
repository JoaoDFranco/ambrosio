// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import {
  canStartImplementationRun,
  canStartIntake,
  DEFAULT_QUEUE_LIMITS,
  orderQueue,
  validateQueueLimits,
  type QueueAdmissionSnapshot,
} from './queue';
import type { WorkItem } from './work-item';

function item(id: string, priority: string | null, createdAt: string): WorkItem {
  return {
    id,
    workspaceId: 'ws-1',
    source: 'ticket',
    origin: 'imported',
    ticketProvider: 'local_md',
    importedVia: 'key',
    externalKey: 'PROJ-1',
    title: id,
    status: 'inbox',
    intakeSubstate: null,
    intakeReturnedFromWaiting: false,
    repo: 'ambrosio',
    priority,
    readiness: null,
    profileKey: null,
    createdAt: new Date(createdAt),
  };
}

function snapshot(overrides: Partial<QueueAdmissionSnapshot> = {}): QueueAdmissionSnapshot {
  return {
    awaitingMyReviewCount: 0,
    runningImplementationRuns: 0,
    runningRunsOnRepo: 0,
    limits: DEFAULT_QUEUE_LIMITS,
    ...overrides,
  };
}

describe('orderQueue', () => {
  it('orders by priority, created time and id deterministically', () => {
    const unordered = [
      item('c', '2', '2026-01-03T00:00:00.000Z'),
      item('a', '1', '2026-01-02T00:00:00.000Z'),
      item('b', '1', '2026-01-01T00:00:00.000Z'),
    ];
    const ordered = orderQueue(unordered);
    expect(ordered.map((entry) => entry.id)).toEqual(['b', 'a', 'c']);
  });
});

describe('canStartImplementationRun', () => {
  it('review-capacity limit of 3 blocks implementation runs but not intakes', () => {
    const atCapacity = snapshot({ awaitingMyReviewCount: 3 });
    const impl = canStartImplementationRun(atCapacity);
    expect(impl.ok).toBe(true);
    if (impl.ok) {
      expect(impl.value.allowed).toBe(false);
      if (!impl.value.allowed) {
        expect(impl.value.reason).toBe('review_capacity');
      }
    }
    const intake = canStartIntake(atCapacity);
    expect(intake.ok && intake.value.allowed).toBe(true);

    const belowCapacity = snapshot({ awaitingMyReviewCount: 2 });
    const allowed = canStartImplementationRun(belowCapacity);
    expect(allowed.ok && allowed.value.allowed).toBe(true);
  });

  it('global limit 2 and per-repository limit 1 deny with the correct reason', () => {
    const globalFull = snapshot({ runningImplementationRuns: 2 });
    const global = canStartImplementationRun(globalFull);
    expect(global.ok).toBe(true);
    if (global.ok) {
      expect(global.value.allowed).toBe(false);
      if (!global.value.allowed) {
        expect(global.value.reason).toBe('global_concurrency');
      }
    }

    const repoFull = snapshot({ runningRunsOnRepo: 1 });
    const repo = canStartImplementationRun(repoFull);
    expect(repo.ok).toBe(true);
    if (repo.ok) {
      expect(repo.value.allowed).toBe(false);
      if (!repo.value.allowed) {
        expect(repo.value.reason).toBe('repo_concurrency');
      }
    }
  });

  it('review capacity wins over global concurrency and global concurrency wins over repo concurrency', () => {
    const allBreached = canStartImplementationRun(
      snapshot({
        awaitingMyReviewCount: 3,
        runningImplementationRuns: 2,
        runningRunsOnRepo: 1,
      }),
    );
    expect(allBreached.ok).toBe(true);
    if (allBreached.ok && !allBreached.value.allowed) {
      expect(allBreached.value.reason).toBe('review_capacity');
    } else {
      expect.unreachable('expected a denial');
    }

    const globalAndRepo = canStartImplementationRun(
      snapshot({ runningImplementationRuns: 2, runningRunsOnRepo: 1 }),
    );
    expect(globalAndRepo.ok).toBe(true);
    if (globalAndRepo.ok && !globalAndRepo.value.allowed) {
      expect(globalAndRepo.value.reason).toBe('global_concurrency');
    } else {
      expect.unreachable('expected a denial');
    }
  });

  it('invalid limits and counts fail closed with validation_failed', () => {
    const nanLimit = canStartImplementationRun(
      snapshot({ limits: { ...DEFAULT_QUEUE_LIMITS, reviewCapacityLimit: Number.NaN } }),
    );
    expect(nanLimit.ok).toBe(false);
    if (!nanLimit.ok) {
      expect(nanLimit.error.code).toBe('validation_failed');
    }

    const negativeLimit = canStartIntake(
      snapshot({ limits: { ...DEFAULT_QUEUE_LIMITS, maxConcurrent: -1 } }),
    );
    expect(negativeLimit.ok).toBe(false);

    const fractionalCount = canStartImplementationRun(snapshot({ awaitingMyReviewCount: 1.5 }));
    expect(fractionalCount.ok).toBe(false);
  });
});

describe('validateQueueLimits', () => {
  it('invalid limits fail closed with validation_failed', () => {
    const negative = validateQueueLimits({ ...DEFAULT_QUEUE_LIMITS, maxConcurrent: -1 });
    expect(negative.ok).toBe(false);
    if (!negative.ok) {
      expect(negative.error.code).toBe('validation_failed');
    }

    const fractional = validateQueueLimits({
      ...DEFAULT_QUEUE_LIMITS,
      reviewCapacityLimit: 1.5,
    });
    expect(fractional.ok).toBe(false);
  });
});
