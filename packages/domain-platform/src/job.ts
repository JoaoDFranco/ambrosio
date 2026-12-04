// SPDX-License-Identifier: Apache-2.0
// Background job lifecycle: state machine, retry backoff, failure classification and at-least-once dedupe.

import {
  ERROR_CODES,
  appError,
  assertNever,
  type AppError,
  type Clock,
  type ErrorCode,
  type Result,
  err,
  ok,
} from '@ambrosio/kernel';

export const JOB_STATUSES = [
  'queued',
  'running',
  'retry_wait',
  'succeeded',
  'dead',
  'cancelled',
] as const;

export type JobStatus = (typeof JOB_STATUSES)[number];

export interface Job {
  readonly id: string;
  readonly kind: string;
  readonly status: JobStatus;
  readonly dedupeKey: string | null;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly runAt: Date;
  readonly leaseExpiresAt: Date | null;
  readonly lastError: AppError | null;
}

export type JobEvent =
  | { readonly kind: 'start'; readonly leaseExpiresAt: Date }
  | { readonly kind: 'resume'; readonly leaseExpiresAt: Date }
  | { readonly kind: 'succeed' }
  | { readonly kind: 'handler_finished'; readonly error: AppError }
  | { readonly kind: 'cancel' }
  | { readonly kind: 'lease_expired' }
  | { readonly kind: 'toggle_off' };

export type FailureDecision =
  | { readonly kind: 'retry' }
  | { readonly kind: 'dead'; readonly reason: 'needs_human' | 'non_retryable' }
  | { readonly kind: 'cancel' };

// Default chosen: one minute base matches typical transient API recovery windows.
export const JOB_RETRY_BASE_SECONDS = 60 as const;

// Default chosen: cap backoff at one hour so stuck jobs surface within a shift.
export const JOB_RETRY_MAX_SECONDS = 3_600 as const;

// Default chosen: five tries balance recovery against runaway loops including lease loss.
export const JOB_MAX_ATTEMPTS = 5 as const;

// Default chosen: five-minute leases tolerate slow handlers without long stale locks.
export const JOB_LEASE_SECONDS = 300 as const;

const TERMINAL_STATUSES: ReadonlySet<JobStatus> = new Set(['succeeded', 'dead', 'cancelled']);

const ACTIVE_DEDUPE_STATUSES: ReadonlySet<JobStatus> = new Set(['queued', 'running', 'retry_wait']);

/** Exponential backoff in seconds for the given attempt number (1-based). */
export function retryDelaySeconds(attempt: number): number {
  const exponent = Math.max(0, attempt - 1);
  const delay = JOB_RETRY_BASE_SECONDS * 2 ** exponent;
  return Math.min(delay, JOB_RETRY_MAX_SECONDS);
}

/** Maps handler errors to retry, dead-letter or cancel decisions. */
export function classifyFailure(error: AppError): FailureDecision {
  switch (error.code) {
    case 'timeout':
    case 'unavailable':
    case 'rate_limited':
    case 'external_failed':
      return { kind: 'retry' };
    case 'unknown_outcome':
      return { kind: 'dead', reason: 'needs_human' };
    case 'toggle_off':
    case 'cancelled':
      return { kind: 'cancel' };
    case 'validation_failed':
    case 'invariant_violated':
    case 'forbidden':
    case 'approval_required':
    case 'approval_invalid':
    case 'approval_used':
    case 'schema_mismatch':
    case 'unsupported':
    case 'not_found':
    case 'conflict':
    case 'stale':
    case 'precondition_failed':
    case 'budget_exceeded':
    case 'base_revision_changed':
    case 'payload_hash_mismatch':
    case 'ground_truth_changed':
    case 'changeset_pending':
    case 'unsupported_in_none_mode':
    case 'workspace_mismatch':
      return { kind: 'dead', reason: 'non_retryable' };
    default:
      return assertNever(error.code);
  }
}

function addSeconds(instant: Date, seconds: number): Date {
  return new Date(instant.getTime() + seconds * 1_000);
}

function withJob(job: Job, patch: Partial<Job>): Job {
  return { ...job, ...patch };
}

/** Applies a domain event to a job snapshot. */
export function transitionJob(job: Job, event: JobEvent, clock: Clock): Result<Job, AppError> {
  if (TERMINAL_STATUSES.has(job.status)) {
    return err(appError('conflict', 'terminal job cannot transition'));
  }

  switch (event.kind) {
    case 'start': {
      if (job.status !== 'queued') {
        return err(appError('conflict', 'start applies only to queued jobs'));
      }
      return ok(
        withJob(job, {
          status: 'running',
          leaseExpiresAt: event.leaseExpiresAt,
        }),
      );
    }
    case 'resume': {
      if (job.status !== 'retry_wait') {
        return err(appError('conflict', 'resume applies only to retry_wait jobs'));
      }
      return ok(
        withJob(job, {
          status: 'running',
          leaseExpiresAt: event.leaseExpiresAt,
        }),
      );
    }
    case 'succeed': {
      if (job.status !== 'running') {
        return err(appError('conflict', 'succeed applies only to running jobs'));
      }
      return ok(
        withJob(job, {
          status: 'succeeded',
          leaseExpiresAt: null,
          lastError: null,
        }),
      );
    }
    case 'handler_finished': {
      if (job.status !== 'running') {
        return err(appError('conflict', 'handler_finished applies only to running jobs'));
      }
      const decision = classifyFailure(event.error);
      if (decision.kind === 'cancel') {
        return ok(
          withJob(job, {
            status: 'cancelled',
            leaseExpiresAt: null,
            lastError: event.error,
          }),
        );
      }
      if (decision.kind === 'dead') {
        return ok(
          withJob(job, {
            status: 'dead',
            leaseExpiresAt: null,
            lastError: event.error,
          }),
        );
      }
      const nextAttempts = job.attempts + 1;
      if (nextAttempts >= job.maxAttempts) {
        return ok(
          withJob(job, {
            status: 'dead',
            leaseExpiresAt: null,
            attempts: nextAttempts,
            lastError: event.error,
          }),
        );
      }
      const delaySeconds = retryDelaySeconds(nextAttempts);
      return ok(
        withJob(job, {
          status: 'retry_wait',
          leaseExpiresAt: null,
          attempts: nextAttempts,
          lastError: event.error,
          runAt: addSeconds(clock.now(), delaySeconds),
        }),
      );
    }
    case 'cancel': {
      if (job.status !== 'queued' && job.status !== 'retry_wait') {
        return err(appError('conflict', 'cancel applies only to queued or retry_wait jobs'));
      }
      return ok(
        withJob(job, {
          status: 'cancelled',
          leaseExpiresAt: null,
        }),
      );
    }
    case 'lease_expired': {
      if (job.status !== 'running') {
        return err(appError('conflict', 'lease_expired applies only to running jobs'));
      }
      if (!isLeaseExpired(job, clock)) {
        return err(appError('conflict', 'lease is still active'));
      }
      // Re-queued runs may execute again; handlers with external writes must dedupe via operation idempotency keys.
      const nextAttempts = job.attempts + 1;
      if (nextAttempts >= job.maxAttempts) {
        return ok(
          withJob(job, {
            status: 'dead',
            leaseExpiresAt: null,
            attempts: nextAttempts,
            lastError: appError('timeout', 'worker lease expired'),
          }),
        );
      }
      return ok(
        withJob(job, {
          status: 'queued',
          leaseExpiresAt: null,
          attempts: nextAttempts,
        }),
      );
    }
    case 'toggle_off': {
      if (job.status !== 'running') {
        return err(appError('conflict', 'toggle_off applies only to running jobs'));
      }
      return ok(
        withJob(job, {
          status: 'cancelled',
          leaseExpiresAt: null,
          lastError: appError('toggle_off', 'schedule toggle disabled'),
        }),
      );
    }
    default:
      return assertNever(event);
  }
}

/** True when a running job lost its worker lease and may be reclaimed. */
export function isLeaseExpired(job: Job, clock: Clock): boolean {
  if (job.status !== 'running' || job.leaseExpiresAt === null) {
    return false;
  }
  return job.leaseExpiresAt.getTime() < clock.now().getTime();
}

/** False while another non-terminal job already holds the dedupe key. */
export function shouldEnqueue(existing: readonly Job[], dedupeKey: string): boolean {
  return !existing.some(
    (job) => job.dedupeKey === dedupeKey && ACTIVE_DEDUPE_STATUSES.has(job.status),
  );
}

export const JOB_ERROR_CODES: readonly ErrorCode[] = ERROR_CODES;
