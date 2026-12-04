// SPDX-License-Identifier: Apache-2.0
import { ERROR_CODES, appError, type Clock } from '@ambrosio/kernel';
import { describe, expect, it } from 'vitest';

import {
  JOB_MAX_ATTEMPTS,
  JOB_RETRY_BASE_SECONDS,
  JOB_RETRY_MAX_SECONDS,
  JOB_STATUSES,
  classifyFailure,
  isLeaseExpired,
  retryDelaySeconds,
  shouldEnqueue,
  transitionJob,
  type Job,
  type JobEvent,
} from './job';

function fixedClock(iso: string): Clock {
  const now = new Date(iso);
  return { now: (): Date => now };
}

function baseJob(overrides: Partial<Job> = {}): Job {
  return {
    id: 'job-1',
    kind: 'sweep.daily',
    status: 'queued',
    dedupeKey: 'sweep.daily@2026-01-01T05:00:00.000Z',
    attempts: 0,
    maxAttempts: JOB_MAX_ATTEMPTS,
    runAt: new Date('2026-01-01T05:00:00.000Z'),
    leaseExpiresAt: null,
    lastError: null,
    ...overrides,
  };
}

describe('retryDelaySeconds', () => {
  it('doubles per attempt and caps at JOB_RETRY_MAX_SECONDS', () => {
    expect(retryDelaySeconds(1)).toBe(JOB_RETRY_BASE_SECONDS);
    expect(retryDelaySeconds(2)).toBe(JOB_RETRY_BASE_SECONDS * 2);
    expect(retryDelaySeconds(3)).toBe(JOB_RETRY_BASE_SECONDS * 4);
    const highAttempt = 20;
    expect(retryDelaySeconds(highAttempt)).toBe(JOB_RETRY_MAX_SECONDS);
  });
});

describe('classifyFailure', () => {
  it('marks unknown_outcome as dead with needs_human and never retryable', () => {
    const decision = classifyFailure(appError('unknown_outcome', 'maybe sent'));
    expect(decision.kind).toBe('dead');
    if (decision.kind === 'dead') {
      expect(decision.reason).toBe('needs_human');
    }
  });

  it('maps toggle_off and cancelled to cancel', () => {
    expect(classifyFailure(appError('toggle_off', 'off')).kind).toBe('cancel');
    expect(classifyFailure(appError('cancelled', 'stopped')).kind).toBe('cancel');
  });

  it('treats the revision, hash, ground-truth, changeset, provider and workspace conflicts as non-retryable', () => {
    for (const code of [
      'base_revision_changed',
      'payload_hash_mismatch',
      'ground_truth_changed',
      'changeset_pending',
      'unsupported_in_none_mode',
      'workspace_mismatch',
    ] as const) {
      expect(classifyFailure(appError(code, 'conflict'))).toEqual({
        kind: 'dead',
        reason: 'non_retryable',
      });
    }
  });

  it('returns a decision for every ErrorCode', () => {
    for (const code of ERROR_CODES) {
      const decision = classifyFailure(appError(code, 'test'));
      expect(['retry', 'dead', 'cancel']).toContain(decision.kind);
    }
  });
});

describe('transitionJob', () => {
  it('dead-letters after JOB_MAX_ATTEMPTS retryable failures', () => {
    const clock = fixedClock('2026-01-01T12:00:00.000Z');
    const job = baseJob({
      status: 'running',
      attempts: JOB_MAX_ATTEMPTS - 1,
      leaseExpiresAt: new Date('2026-01-01T12:05:00.000Z'),
    });
    const event: JobEvent = {
      kind: 'handler_finished',
      error: appError('timeout', 'slow'),
    };
    const result = transitionJob(job, event, clock);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.status).toBe('dead');
    expect(result.value.attempts).toBe(JOB_MAX_ATTEMPTS);
  });

  it('moves retryable failures to retry_wait with a later runAt', () => {
    const clock = fixedClock('2026-01-01T12:00:00.000Z');
    const job = baseJob({
      status: 'running',
      attempts: 0,
      leaseExpiresAt: new Date('2026-01-01T12:05:00.000Z'),
    });
    const result = transitionJob(
      job,
      { kind: 'handler_finished', error: appError('unavailable', 'down') },
      clock,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.status).toBe('retry_wait');
    expect(result.value.attempts).toBe(1);
    expect(result.value.runAt.getTime()).toBeGreaterThan(clock.now().getTime());
  });

  it('rejects illegal transitions with conflict', () => {
    const clock = fixedClock('2026-01-01T12:00:00.000Z');
    const succeeded = baseJob({ status: 'succeeded' });
    const fromSucceeded = transitionJob(
      succeeded,
      { kind: 'start', leaseExpiresAt: new Date('2026-01-01T12:05:00.000Z') },
      clock,
    );
    expect(fromSucceeded.ok).toBe(false);
    if (fromSucceeded.ok) {
      return;
    }
    expect(fromSucceeded.error.code).toBe('conflict');
    const dead = baseJob({ status: 'dead' });
    const fromDead = transitionJob(
      dead,
      { kind: 'start', leaseExpiresAt: new Date('2026-01-01T12:05:00.000Z') },
      clock,
    );
    expect(fromDead.ok).toBe(false);
    if (fromDead.ok) {
      return;
    }
    expect(fromDead.error.code).toBe('conflict');
  });

  it('dead-letters when lease expires at max attempts', () => {
    const clock = fixedClock('2026-01-01T12:00:00.000Z');
    const job = baseJob({
      status: 'running',
      attempts: JOB_MAX_ATTEMPTS - 1,
      leaseExpiresAt: new Date('2026-01-01T11:59:00.000Z'),
    });
    const result = transitionJob(job, { kind: 'lease_expired' }, clock);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.status).toBe('dead');
    expect(result.value.attempts).toBe(JOB_MAX_ATTEMPTS);
  });

  it('requeues an expired lease and rejects a premature lease_expired event', () => {
    const now = new Date('2026-01-01T12:00:00.000Z');
    const clock = fixedClock(now.toISOString());
    const expired = baseJob({
      status: 'running',
      leaseExpiresAt: new Date('2026-01-01T11:59:00.000Z'),
    });
    const requeue = transitionJob(expired, { kind: 'lease_expired' }, clock);
    expect(requeue.ok).toBe(true);
    if (!requeue.ok) {
      return;
    }
    expect(requeue.value.status).toBe('queued');
    expect(requeue.value.attempts).toBe(1);
    expect(requeue.value.leaseExpiresAt).toBeNull();

    const active = baseJob({
      status: 'running',
      leaseExpiresAt: new Date('2026-01-01T12:05:00.000Z'),
    });
    expect(transitionJob(active, { kind: 'lease_expired' }, clock).ok).toBe(false);
  });

  it('cancels a running job on toggle_off', () => {
    const clock = fixedClock('2026-01-01T12:00:00.000Z');
    const running = baseJob({
      status: 'running',
      leaseExpiresAt: new Date('2026-01-01T12:05:00.000Z'),
    });
    const result = transitionJob(running, { kind: 'toggle_off' }, clock);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.status).toBe('cancelled');
  });
});

describe('shouldEnqueue and lease expiry', () => {
  it('dedupes on dedupeKey while non-terminal', () => {
    const key = 'prsync.poll';
    const existing = [
      baseJob({
        dedupeKey: key,
        status: 'running',
        leaseExpiresAt: new Date('2026-01-01T12:05:00.000Z'),
      }),
    ];
    expect(shouldEnqueue(existing, key)).toBe(false);
    expect(shouldEnqueue([], key)).toBe(true);
    expect(shouldEnqueue([baseJob({ dedupeKey: key, status: 'succeeded' })], key)).toBe(true);
  });

  it('treats a running job with an expired lease as reclaimable', () => {
    const clock = fixedClock('2026-01-01T12:00:00.000Z');
    const job = baseJob({
      status: 'running',
      leaseExpiresAt: new Date('2026-01-01T11:00:00.000Z'),
    });
    expect(isLeaseExpired(job, clock)).toBe(true);
    const fresh = baseJob({
      status: 'running',
      leaseExpiresAt: new Date('2026-01-01T12:30:00.000Z'),
    });
    expect(isLeaseExpired(fresh, clock)).toBe(false);
  });
});

describe('JOB_STATUSES', () => {
  it('lists the persisted job statuses', () => {
    expect([...JOB_STATUSES]).toEqual([
      'queued',
      'running',
      'retry_wait',
      'succeeded',
      'dead',
      'cancelled',
    ]);
  });
});
