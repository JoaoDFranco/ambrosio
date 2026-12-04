// SPDX-License-Identifier: Apache-2.0
// In-memory job queue and schedule stores with deterministic dequeue order.

import type { Tx } from '@ambrosio/app-kit';
import { appError, type AppError, type Result, err, ok } from '@ambrosio/kernel';
import type { JobStatus } from '@ambrosio/domain-platform';
import { isLeaseExpired, transitionJob } from '@ambrosio/domain-platform';
import type { Clock } from '@ambrosio/kernel';

import type {
  JobClaimFilter,
  JobRepository,
  JobScheduleDefault,
  JobScheduleRepository,
  JobScheduleRow,
  NewJob,
  StoredJob,
} from '../ports/jobs';

function compareJobs(a: StoredJob, b: StoredJob): number {
  const runDiff = a.runAt.getTime() - b.runAt.getTime();
  if (runDiff !== 0) {
    return runDiff;
  }
  return a.id.localeCompare(b.id);
}

function isDue(job: StoredJob, now: Date, clock: Clock): boolean {
  if (job.status === 'queued' || job.status === 'retry_wait') {
    return job.runAt.getTime() <= now.getTime();
  }
  if (job.status === 'running') {
    return isLeaseExpired(job, clock);
  }
  return false;
}

export class InMemoryJobRepository implements JobRepository {
  private readonly rows = new Map<string, StoredJob>();
  private readonly clock: Clock;

  constructor(clock: Clock) {
    this.clock = clock;
  }

  all(): readonly StoredJob[] {
    return [...this.rows.values()];
  }

  insert(tx: Tx, job: NewJob): Promise<Result<StoredJob, AppError>> {
    void tx;
    if (job.dedupeKey !== null) {
      for (const existing of this.rows.values()) {
        if (
          existing.kind === job.kind &&
          existing.dedupeKey === job.dedupeKey &&
          (existing.status === 'queued' ||
            existing.status === 'running' ||
            existing.status === 'retry_wait')
        ) {
          return Promise.resolve(err(appError('conflict', 'active dedupe key already exists')));
        }
      }
    }
    const stored: StoredJob = {
      id: job.id,
      kind: job.kind,
      payload: job.payload,
      status: 'queued',
      dedupeKey: job.dedupeKey,
      attempts: 0,
      maxAttempts: job.maxAttempts,
      runAt: job.runAt,
      leaseExpiresAt: null,
      lastError: null,
    };
    this.rows.set(stored.id, stored);
    return Promise.resolve(ok(stored));
  }

  findActiveByDedupeKey(tx: Tx, kind: string, dedupeKey: string): Promise<StoredJob | null> {
    void tx;
    for (const job of this.rows.values()) {
      if (
        job.kind === kind &&
        job.dedupeKey === dedupeKey &&
        (job.status === 'queued' || job.status === 'running' || job.status === 'retry_wait')
      ) {
        return Promise.resolve(job);
      }
    }
    return Promise.resolve(null);
  }

  claimNext(
    tx: Tx,
    now: Date,
    workerId: string,
    leaseUntil: Date,
    isClaimable: JobClaimFilter,
  ): Promise<StoredJob | null> {
    void tx;
    const candidates = [...this.rows.values()]
      .filter((job) => isDue(job, now, this.clock) && isClaimable(job.kind))
      .sort(compareJobs);

    for (const candidate of candidates) {
      let working = candidate;
      if (working.status === 'running') {
        const expired = transitionJob(working, { kind: 'lease_expired' }, this.clock);
        if (!expired.ok) {
          continue;
        }
        working = { ...working, ...expired.value };
        this.rows.set(working.id, working);
      }
      const event =
        working.status === 'retry_wait'
          ? ({ kind: 'resume', leaseExpiresAt: leaseUntil } as const)
          : ({ kind: 'start', leaseExpiresAt: leaseUntil } as const);
      const started = transitionJob(working, event, this.clock);
      if (!started.ok) {
        continue;
      }
      const running: StoredJob = { ...working, ...started.value, lockedBy: workerId };
      this.rows.set(running.id, running);
      return Promise.resolve(running);
    }
    return Promise.resolve(null);
  }

  update(tx: Tx, job: StoredJob): Promise<void> {
    void tx;
    this.rows.set(job.id, job);
    return Promise.resolve();
  }

  findById(tx: Tx, id: string): Promise<StoredJob | null> {
    void tx;
    return Promise.resolve(this.rows.get(id) ?? null);
  }

  listByStatuses(tx: Tx, statuses: readonly JobStatus[]): Promise<readonly StoredJob[]> {
    void tx;
    const allowed = new Set(statuses);
    return Promise.resolve([...this.rows.values()].filter((job) => allowed.has(job.status)));
  }
}

export class InMemoryJobScheduleRepository implements JobScheduleRepository {
  private readonly rows = new Map<string, JobScheduleRow>();

  list(tx: Tx): Promise<readonly JobScheduleRow[]> {
    void tx;
    return Promise.resolve([...this.rows.values()].sort((a, b) => a.kind.localeCompare(b.kind)));
  }

  upsertDefault(tx: Tx, row: JobScheduleDefault): Promise<void> {
    void tx;
    if (this.rows.has(row.kind)) {
      return Promise.resolve();
    }
    this.rows.set(row.kind, {
      kind: row.kind,
      spec: row.spec,
      toggleKey: row.toggleKey,
      timezone: row.timezone,
      enabled: row.enabled,
      lastRunAt: null,
      nextRunAt: row.nextRunAt,
    });
    return Promise.resolve();
  }

  advance(tx: Tx, kind: JobScheduleRow['kind'], lastRunAt: Date, nextRunAt: Date): Promise<void> {
    void tx;
    const row = this.rows.get(kind);
    if (row === undefined) {
      return Promise.resolve();
    }
    this.rows.set(kind, {
      ...row,
      lastRunAt,
      nextRunAt,
    });
    return Promise.resolve();
  }
}
