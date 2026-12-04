// SPDX-License-Identifier: Apache-2.0
// Background job enqueue, handler registry, lease-based execution and retries.

import type { AppDeps, Tx, UseCaseContext } from '@ambrosio/app-kit';
import { appError, invariant, type Result, err, ok } from '@ambrosio/kernel';
import {
  DEFAULT_JOB_SCHEDULES,
  JOB_MAX_ATTEMPTS,
  JOB_LEASE_SECONDS,
  isScheduleEnabled,
  shouldEnqueue,
  transitionJob,
  type Job,
  type JobEvent,
} from '@ambrosio/domain-platform';
import { JobKindSchema, type JobKind } from '@ambrosio/schemas';
import { Value } from '@sinclair/typebox/value';

import type { JobRepository, StoredJob } from './ports/jobs';

/** The job as a handler sees it: the queue fields plus the payload the enqueuer stored. */
export type JobInvocation = Job & { readonly payload?: unknown };

export type JobHandler = (
  job: JobInvocation,
  ctx: UseCaseContext,
  signal?: AbortSignal,
) => Promise<Result<void>>;

export interface RunNextOptions {
  /** Workspace the handler runs for; defaults to the single local workspace. */
  readonly workspaceId?: string;
  /** Kinds the worker must not claim on this call, whatever their toggle says. */
  readonly excludeKinds?: readonly JobKind[];
  /** Aborted when the worker is shutting down; handed to the handler unchanged. */
  readonly signal?: AbortSignal;
  /** Called once the claim has committed and before the handler starts. */
  readonly onClaimed?: (job: Job) => void;
}

/**
 * Lease lengths for kinds whose handler legitimately runs longer than the default lease. A gate
 * run lasts about two hours, and the default lease would let the queue hand the same job to a
 * second worker while the first is still running it.
 */
export const LONG_RUNNING_LEASE_SECONDS: Readonly<Partial<Record<JobKind, number>>> = {
  'changeset.gate': 10_800,
};

const DEFAULT_WORKSPACE_ID = '00000000-0000-4000-8000-000000000001';

export interface EnqueueRequest {
  readonly kind: JobKind;
  readonly payload: unknown;
  readonly dedupeKey: string;
  readonly runAt?: Date;
}

export type JobRunOutcome = {
  readonly job: Job;
  readonly terminalStatus: Job['status'];
};

interface JobServicePorts {
  readonly jobs: JobRepository;
}

function scheduleEntryForKind(kind: string) {
  return DEFAULT_JOB_SCHEDULES.find((entry) => entry.kind === kind);
}

function stripPayload(job: StoredJob): Job {
  return {
    id: job.id,
    kind: job.kind,
    status: job.status,
    dedupeKey: job.dedupeKey,
    attempts: job.attempts,
    maxAttempts: job.maxAttempts,
    runAt: job.runAt,
    leaseExpiresAt: job.leaseExpiresAt,
    lastError: job.lastError,
  };
}

function mergeStored(base: StoredJob, patch: Job): StoredJob {
  return { ...base, ...patch };
}

function longRunningLeaseSeconds(kind: string): number | undefined {
  return Object.entries(LONG_RUNNING_LEASE_SECONDS).find(([name]) => name === kind)?.[1];
}

export class JobService {
  private readonly clock: AppDeps['clock'];
  private readonly ids: AppDeps['ids'];
  private readonly uow: AppDeps['uow'];
  private readonly toggles: AppDeps['toggles'];
  private readonly logger: AppDeps['logger'];
  private readonly jobs: JobRepository;
  private readonly handlers = new Map<string, JobHandler>();

  constructor(deps: AppDeps, ports: JobServicePorts) {
    this.clock = deps.clock;
    this.ids = deps.ids;
    this.uow = deps.uow;
    this.toggles = deps.toggles;
    this.logger = deps.logger;
    this.jobs = ports.jobs;
  }

  register(kind: JobKind, handler: JobHandler): void {
    invariant(!this.handlers.has(kind), `handler already registered for ${kind}`);
    this.handlers.set(kind, handler);
  }

  async enqueue(ctx: UseCaseContext, request: EnqueueRequest): Promise<Result<Job>> {
    void ctx;
    if (!Value.Check(JobKindSchema, request.kind)) {
      return err(appError('unsupported', 'unknown job kind', { kind: String(request.kind) }));
    }
    if (!this.handlers.has(request.kind)) {
      return err(appError('validation_failed', 'no handler registered for job kind'));
    }
    return this.uow.run(async (tx) => {
      const active = await this.jobs.findActiveByDedupeKey(tx, request.kind, request.dedupeKey);
      const existing = active === null ? [] : [stripPayload(active)];
      if (!shouldEnqueue(existing, request.dedupeKey)) {
        return ok(stripPayload(active as StoredJob));
      }
      const runAt = request.runAt ?? this.clock.now();
      const inserted = await this.jobs.insert(tx, {
        id: this.ids.next(),
        kind: request.kind,
        payload: request.payload,
        dedupeKey: request.dedupeKey,
        runAt,
        maxAttempts: JOB_MAX_ATTEMPTS,
      });
      if (inserted.ok) {
        return ok(stripPayload(inserted.value));
      }
      if (inserted.error.code !== 'conflict') {
        return inserted;
      }
      const again = await this.jobs.findActiveByDedupeKey(tx, request.kind, request.dedupeKey);
      if (again === null) {
        return err(appError('conflict', 'dedupe conflict without an active job'));
      }
      return ok(stripPayload(again));
    });
  }

  async cancel(ctx: UseCaseContext, id: string): Promise<Result<Job>> {
    void ctx;
    return this.uow.run(async (tx) => {
      const row = await this.jobs.findById(tx, id);
      if (row === null) {
        return err(appError('not_found', 'job not found'));
      }
      const cancelled = transitionJob(stripPayload(row), { kind: 'cancel' }, this.clock);
      if (!cancelled.ok) {
        return cancelled;
      }
      const stored = mergeStored(row, cancelled.value);
      await this.jobs.update(tx, stored);
      return ok(stripPayload(stored));
    });
  }

  /**
   * Claims and runs one job. The claim and the finish are separate short transactions so a
   * handler never holds a transaction open; the finish is applied only while the row is still
   * running under the claiming worker, so a job the queue reclaimed meanwhile is left as stored.
   */
  async runNext(
    workerId: string,
    options: RunNextOptions = {},
  ): Promise<Result<JobRunOutcome | null>> {
    const ctx: UseCaseContext = {
      actor: 'job.worker',
      workspaceId: options.workspaceId ?? DEFAULT_WORKSPACE_ID,
      requestId: this.ids.next(),
    };
    const excluded: ReadonlySet<string> = new Set(options.excludeKinds ?? []);
    const claimed = await this.claim(workerId, excluded);
    if (claimed === null) {
      return ok(null);
    }
    options.onClaimed?.(stripPayload(claimed));
    const handler = this.handlers.get(claimed.kind);
    if (handler === undefined) {
      return this.finish(claimed, workerId, {
        kind: 'handler_finished',
        error: appError('unsupported', 'no handler exists for this job kind', {
          kind: claimed.kind,
        }),
      });
    }

    let handlerResult: Result<void>;
    try {
      handlerResult = await handler(
        { ...stripPayload(claimed), payload: claimed.payload },
        ctx,
        options.signal,
      );
    } catch (cause) {
      const error = appError('invariant_violated', 'job handler threw', undefined, cause);
      this.logger.error('job handler threw', { jobId: claimed.id, kind: claimed.kind });
      handlerResult = err(error);
    }

    return this.finish(
      claimed,
      workerId,
      handlerResult.ok
        ? { kind: 'succeed' }
        : { kind: 'handler_finished', error: handlerResult.error },
    );
  }

  private async claim(workerId: string, excluded: ReadonlySet<string>): Promise<StoredJob | null> {
    return this.uow.run(async (tx) => {
      await this.cancelToggleOffQueued(tx);
      const now = this.clock.now();
      const leaseUntil = new Date(now.getTime() + JOB_LEASE_SECONDS * 1_000);
      const claimed = await this.jobs.claimNext(
        tx,
        now,
        workerId,
        leaseUntil,
        (kind) => this.isRunnable(kind) && !excluded.has(kind),
      );
      if (claimed === null) {
        return null;
      }
      const longLease = longRunningLeaseSeconds(claimed.kind);
      if (longLease === undefined) {
        return claimed;
      }
      const extended: StoredJob = {
        ...claimed,
        leaseExpiresAt: new Date(now.getTime() + longLease * 1_000),
      };
      await this.jobs.update(tx, extended);
      return extended;
    });
  }

  private isRunnable(kind: string): boolean {
    const entry = scheduleEntryForKind(kind);
    if (entry === undefined) {
      return true;
    }
    if (entry.toggleKey === null) {
      return true;
    }
    return isScheduleEnabled(entry, this.toggles.mode(entry.toggleKey));
  }

  private async cancelToggleOffQueued(tx: Tx): Promise<void> {
    const queued = await this.jobs.listByStatuses(tx, ['queued', 'retry_wait']);
    for (const row of queued) {
      if (this.isRunnable(row.kind)) {
        continue;
      }
      const toggleError = appError('toggle_off', 'schedule toggle disabled');
      const cancelled = transitionJob(stripPayload(row), { kind: 'cancel' }, this.clock);
      if (!cancelled.ok) {
        continue;
      }
      const stored = mergeStored(row, {
        ...cancelled.value,
        lastError: toggleError,
      });
      await this.jobs.update(tx, stored);
    }
  }

  private async finish(
    claimed: StoredJob,
    workerId: string,
    event: JobEvent,
  ): Promise<Result<JobRunOutcome>> {
    return this.uow.run(async (tx) => {
      const current = await this.jobs.findById(tx, claimed.id);
      if (current === null) {
        return err(appError('not_found', 'job not found'));
      }
      const stillOwned =
        current.status === 'running' &&
        current.lockedBy === workerId &&
        current.attempts === claimed.attempts;
      if (!stillOwned) {
        return ok({ job: stripPayload(current), terminalStatus: current.status });
      }
      const transitioned = transitionJob(stripPayload(current), event, this.clock);
      if (!transitioned.ok) {
        return transitioned;
      }
      const stored = mergeStored(current, transitioned.value);
      await this.jobs.update(tx, stored);
      return ok({ job: stripPayload(stored), terminalStatus: stored.status });
    });
  }
}

export type { JobKind };
