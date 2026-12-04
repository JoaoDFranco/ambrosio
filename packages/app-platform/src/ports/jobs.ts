// SPDX-License-Identifier: Apache-2.0
// Job queue and schedule persistence ports for background work.

import type { Tx } from '@ambrosio/app-kit';
import type { AppError, Result } from '@ambrosio/kernel';
import type { Job, JobStatus } from '@ambrosio/domain-platform';
import type { ScheduleSpec } from '@ambrosio/domain-platform';
import type { JobKind, ToggleKey } from '@ambrosio/schemas';

export interface StoredJob extends Job {
  readonly payload: unknown;
  /** The worker holding the lease while the job is running; absent for a job nobody holds. */
  readonly lockedBy?: string | null;
}

export interface NewJob {
  readonly id: string;
  readonly kind: string;
  readonly payload: unknown;
  readonly dedupeKey: string | null;
  readonly runAt: Date;
  readonly maxAttempts: number;
}

export interface JobScheduleRow {
  readonly kind: JobKind;
  readonly spec: ScheduleSpec;
  readonly toggleKey: ToggleKey | null;
  readonly timezone: string;
  readonly enabled: boolean;
  readonly lastRunAt: Date | null;
  readonly nextRunAt: Date | null;
}

export interface JobScheduleDefault {
  readonly kind: JobKind;
  readonly spec: ScheduleSpec;
  readonly toggleKey: ToggleKey | null;
  readonly timezone: string;
  readonly enabled: boolean;
  readonly nextRunAt: Date;
}

export type JobClaimFilter = (kind: string) => boolean;

export interface JobRepository {
  insert(tx: Tx, job: NewJob): Promise<Result<StoredJob, AppError>>;
  findActiveByDedupeKey(tx: Tx, kind: string, dedupeKey: string): Promise<StoredJob | null>;
  claimNext(
    tx: Tx,
    now: Date,
    workerId: string,
    leaseUntil: Date,
    isClaimable: JobClaimFilter,
  ): Promise<StoredJob | null>;
  update(tx: Tx, job: StoredJob): Promise<void>;
  findById(tx: Tx, id: string): Promise<StoredJob | null>;
  listByStatuses(tx: Tx, statuses: readonly JobStatus[]): Promise<readonly StoredJob[]>;
}

export interface JobScheduleRepository {
  list(tx: Tx): Promise<readonly JobScheduleRow[]>;
  upsertDefault(tx: Tx, row: JobScheduleDefault): Promise<void>;
  advance(tx: Tx, kind: JobKind, lastRunAt: Date, nextRunAt: Date): Promise<void>;
}
