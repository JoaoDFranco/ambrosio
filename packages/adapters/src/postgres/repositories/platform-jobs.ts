// SPDX-License-Identifier: Apache-2.0
/**
 * PostgreSQL job and job-schedule repositories. Both run on the app pool inside the caller's
 * transaction. Claims use `FOR UPDATE SKIP LOCKED` on the same due-job filter as the job queue.
 */

import type { Tx } from '@ambrosio/app-kit';
import type {
  JobClaimFilter,
  JobRepository,
  JobScheduleDefault,
  JobScheduleRepository,
  JobScheduleRow,
  NewJob,
  StoredJob,
} from '@ambrosio/app-platform';
import {
  ERROR_CODES,
  appError,
  err,
  ok,
  type AppError,
  type ErrorCode,
  type Result,
} from '@ambrosio/kernel';
import { JobKindSchema, TOGGLE_KEYS, type ToggleKey } from '@ambrosio/schemas';
import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import type { Insertable, Selectable, Updateable } from 'kysely';

import type { JobScheduleTable, JobTable } from '../db-types.js';
import { redactSecrets } from '../../system/logger.js';
import { buildClaimSelectQuery } from '../job-queue.js';
import { txOf } from '../unit-of-work.js';
import {
  decodeStored,
  errOf,
  jsonbOf,
  throwFailure,
  throwMapped,
  unwrapStored,
} from './repository-support.js';

const ERROR_CODE_SET: ReadonlySet<string> = new Set(ERROR_CODES);
const TOGGLE_KEY_SET: ReadonlySet<string> = new Set(TOGGLE_KEYS);
type JobStatus = StoredJob['status'];

const TERMINAL_STATUSES: ReadonlySet<JobStatus> = new Set(['succeeded', 'dead', 'cancelled']);

const TimeOfDaySchema = Type.String({ pattern: '^([01][0-9]|2[0-3]):[0-5][0-9]$' });

const ScheduleSpecSchema = Type.Union([
  Type.Object(
    { kind: Type.Literal('daily'), at: TimeOfDaySchema },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      kind: Type.Literal('weekly'),
      day: Type.Union([
        Type.Literal('mon'),
        Type.Literal('tue'),
        Type.Literal('wed'),
        Type.Literal('thu'),
        Type.Literal('fri'),
        Type.Literal('sat'),
        Type.Literal('sun'),
      ]),
      at: TimeOfDaySchema,
    },
    { additionalProperties: false },
  ),
  Type.Object(
    { kind: Type.Literal('interval'), everyMinutes: Type.Integer({ minimum: 1 }) },
    { additionalProperties: false },
  ),
  Type.Object(
    { kind: Type.Literal('adaptive'), source: Type.Literal('prsync') },
    { additionalProperties: false },
  ),
]);

function decodeLastError(value: JobTable['last_error']): AppError | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return null;
  }
  const message = value['message'];
  const code = value['code'];
  const resolved: ErrorCode =
    typeof code === 'string' && ERROR_CODE_SET.has(code) ? (code as ErrorCode) : 'external_failed';
  return appError(resolved, typeof message === 'string' ? message : 'job failed');
}

function jobOf(row: Selectable<JobTable>): StoredJob {
  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    dedupeKey: row.dedupe_key,
    attempts: row.attempts,
    maxAttempts: row.max_attempts,
    runAt: row.run_at,
    leaseExpiresAt: row.lease_expires_at,
    lastError: decodeLastError(row.last_error),
    payload: row.payload,
    lockedBy: row.locked_by,
  };
}

/** Kysely implementation of {@link JobRepository}; wire it with the app pool. */
export class PgJobRepository implements JobRepository {
  async insert(tx: Tx, job: NewJob): Promise<Result<StoredJob>> {
    const payload = jsonbOf<JobTable['payload']>(job.payload);
    if (!payload.ok) {
      return err(appError('validation_failed', 'job payload is not canonical JSON'));
    }
    const row: Insertable<JobTable> = {
      id: job.id,
      kind: job.kind,
      payload: payload.value,
      status: 'queued',
      dedupe_key: job.dedupeKey,
      max_attempts: job.maxAttempts,
      run_at: job.runAt,
    };
    try {
      const inserted = await txOf(tx)
        .insertInto('public.job')
        .values(row)
        .returningAll()
        .executeTakeFirstOrThrow();
      return ok(jobOf(inserted));
    } catch (error) {
      return errOf(error);
    }
  }

  async findActiveByDedupeKey(tx: Tx, kind: string, dedupeKey: string): Promise<StoredJob | null> {
    try {
      const row = await txOf(tx)
        .selectFrom('public.job')
        .selectAll()
        .where('kind', '=', kind)
        .where('dedupe_key', '=', dedupeKey)
        .where('status', 'in', ['queued', 'running', 'retry_wait'])
        .executeTakeFirst();
      return row === undefined ? null : jobOf(row);
    } catch (error) {
      return throwMapped(error);
    }
  }

  async claimNext(
    tx: Tx,
    now: Date,
    workerId: string,
    leaseUntil: Date,
    isClaimable: JobClaimFilter,
  ): Promise<StoredJob | null> {
    try {
      const trx = txOf(tx);
      const dueKinds = await trx
        .selectFrom('public.job')
        .select('kind')
        .distinct()
        .where('status', 'in', ['queued', 'retry_wait'])
        .where('run_at', '<=', now)
        .execute();
      const kinds = dueKinds.map((entry) => entry.kind).filter((kind) => isClaimable(kind));
      if (kinds.length === 0) {
        return null;
      }
      const due = await buildClaimSelectQuery(trx, {
        workerId,
        kinds,
        limit: 1,
        now,
      }).executeTakeFirst();
      if (due === undefined) {
        return null;
      }
      const claimed = await trx
        .updateTable('public.job')
        .set({
          status: 'running',
          locked_by: workerId,
          lease_expires_at: leaseUntil,
          attempts: due.attempts + 1,
          updated_at: now,
        })
        .where('id', '=', due.id)
        .returningAll()
        .executeTakeFirstOrThrow();
      return jobOf(claimed);
    } catch (error) {
      return throwMapped(error);
    }
  }

  async update(tx: Tx, job: StoredJob): Promise<void> {
    const payload = jsonbOf<JobTable['payload']>(job.payload);
    if (!payload.ok) {
      throwFailure('validation_failed', 'job payload is not canonical JSON');
    }
    const lastError =
      job.lastError === null
        ? null
        : jsonbOf<NonNullable<JobTable['last_error']>>({
            code: job.lastError.code,
            message: redactSecrets(job.lastError.message),
          });
    if (lastError !== null && !lastError.ok) {
      throwFailure('validation_failed', 'job error is not canonical JSON');
    }
    const terminal = TERMINAL_STATUSES.has(job.status);
    const now = new Date();
    const patch: Updateable<JobTable> = {
      status: job.status,
      dedupe_key: job.dedupeKey,
      attempts: job.attempts,
      max_attempts: job.maxAttempts,
      run_at: job.runAt,
      lease_expires_at: job.status === 'running' ? job.leaseExpiresAt : null,
      payload: payload.value,
      last_error: lastError === null ? null : lastError.value,
      updated_at: now,
      ...(job.status === 'running' ? {} : { locked_by: null }),
      ...(terminal ? { finished_at: now } : {}),
    };
    try {
      const updated = await txOf(tx)
        .updateTable('public.job')
        .set(patch)
        .where('id', '=', job.id)
        .returning('id')
        .executeTakeFirst();
      if (updated === undefined) {
        throwFailure('not_found', 'job not found');
      }
    } catch (error) {
      throwMapped(error);
    }
  }

  async findById(tx: Tx, id: string): Promise<StoredJob | null> {
    try {
      const row = await txOf(tx)
        .selectFrom('public.job')
        .selectAll()
        .where('id', '=', id)
        .executeTakeFirst();
      return row === undefined ? null : jobOf(row);
    } catch (error) {
      return throwMapped(error);
    }
  }

  async listByStatuses(tx: Tx, statuses: readonly JobStatus[]): Promise<readonly StoredJob[]> {
    if (statuses.length === 0) {
      return [];
    }
    try {
      const rows = await txOf(tx)
        .selectFrom('public.job')
        .selectAll()
        .where('status', 'in', [...statuses])
        .orderBy('run_at', 'asc')
        .execute();
      return rows.map(jobOf);
    } catch (error) {
      return throwMapped(error);
    }
  }
}

function scheduleOf(row: Selectable<JobScheduleTable>): JobScheduleRow {
  if (!Value.Check(JobKindSchema, row.kind)) {
    throwFailure('schema_mismatch', 'stored schedule kind is not a known job kind');
  }
  const spec = unwrapStored(decodeStored(ScheduleSpecSchema, row.spec, 'schedule spec'));
  let toggleKey: ToggleKey | null = null;
  if (row.toggle_key !== null) {
    if (!TOGGLE_KEY_SET.has(row.toggle_key)) {
      throwFailure('schema_mismatch', 'stored schedule toggle key is not a known toggle');
    }
    toggleKey = row.toggle_key as ToggleKey;
  }
  return {
    kind: row.kind,
    spec,
    toggleKey,
    timezone: row.timezone,
    enabled: row.enabled,
    lastRunAt: row.last_run_at,
    nextRunAt: row.next_run_at,
  };
}

/** Kysely implementation of {@link JobScheduleRepository}; wire it with the app pool. */
export class PgJobScheduleRepository implements JobScheduleRepository {
  async list(tx: Tx): Promise<readonly JobScheduleRow[]> {
    try {
      const rows = await txOf(tx)
        .selectFrom('public.job_schedule')
        .selectAll()
        .orderBy('kind', 'asc')
        .execute();
      return rows.map(scheduleOf);
    } catch (error) {
      return throwMapped(error);
    }
  }

  /** Inserts a default schedule; an existing row for the kind keeps its edited values. */
  async upsertDefault(tx: Tx, row: JobScheduleDefault): Promise<void> {
    const spec = jsonbOf<JobScheduleTable['spec']>(row.spec);
    if (!spec.ok) {
      throwFailure('validation_failed', 'schedule spec is not canonical JSON');
    }
    try {
      await txOf(tx)
        .insertInto('public.job_schedule')
        .values({
          kind: row.kind,
          spec: spec.value,
          toggle_key: row.toggleKey,
          timezone: row.timezone,
          enabled: row.enabled,
          next_run_at: row.nextRunAt,
        })
        .onConflict((conflict) => conflict.column('kind').doNothing())
        .execute();
    } catch (error) {
      throwMapped(error);
    }
  }

  async advance(
    tx: Tx,
    kind: JobScheduleRow['kind'],
    lastRunAt: Date,
    nextRunAt: Date,
  ): Promise<void> {
    try {
      await txOf(tx)
        .updateTable('public.job_schedule')
        .set({ last_run_at: lastRunAt, next_run_at: nextRunAt, updated_at: new Date() })
        .where('kind', '=', kind)
        .execute();
    } catch (error) {
      throwMapped(error);
    }
  }
}
