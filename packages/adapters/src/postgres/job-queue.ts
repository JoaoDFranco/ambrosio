// SPDX-License-Identifier: Apache-2.0
/**
 * PostgreSQL-backed job queue with SKIP LOCKED claims and dedupe keys.
 * Uses the platform job table only.
 */

import {
  appError,
  CanonicalJsonError,
  canonicalJson,
  err,
  ok,
  type AppError,
  type Result,
} from '@ambrosio/kernel';
import type { Tx } from '@ambrosio/app-kit';
import {
  sql,
  type Insertable,
  type Kysely,
  type Selectable,
  type SelectQueryBuilder,
  type Transaction,
  type Updateable,
} from 'kysely';

import type { Database, Generated, JobTable } from './db-types.js';
import { mapPgError } from './db.js';
import { redactSecrets } from '../system/logger.js';
import { txOf } from './unit-of-work.js';

type ActiveJobStatus = 'queued' | 'running' | 'retry_wait';

/** Default chosen: five minutes gives workers time to finish before reclaim makes the job available again. */
export const DEFAULT_CLAIM_LEASE_SECONDS = 300 as const;

export interface EnqueueJobInput {
  readonly kind: string;
  readonly payload: unknown;
  readonly dedupeKey?: string;
  readonly runAt?: Date;
  readonly maxAttempts: number;
}

export interface EnqueueJobResult {
  readonly jobId: string;
  readonly deduplicated: boolean;
}

export interface ClaimedJob {
  readonly id: string;
  readonly kind: string;
  readonly payload: unknown;
  readonly status: 'running';
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly runAt: Date;
  readonly lockedBy: string;
  readonly leaseExpiresAt: Date;
}

export interface ClaimJobsInput {
  readonly workerId: string;
  readonly kinds?: readonly string[];
  readonly limit: number;
  readonly now: Date;
  readonly leaseSeconds?: number;
  readonly leaseExpiresAt?: Date;
}

type JobStatusValue = JobTable['status'] extends Generated<infer S> ? S : never;

export interface FailJobInput {
  readonly nextStatus: Exclude<JobStatusValue, 'queued' | 'running'>;
  readonly runAt?: Date;
  readonly error: AppError;
}

function resolveLeaseExpiresAt(input: ClaimJobsInput): Date {
  if (input.leaseExpiresAt !== undefined) {
    return input.leaseExpiresAt;
  }
  const seconds = input.leaseSeconds ?? DEFAULT_CLAIM_LEASE_SECONDS;
  return new Date(input.now.getTime() + seconds * 1_000);
}

function redactedLastError(error: AppError): JobTable['last_error'] {
  return { message: redactSecrets(error.message) };
}

function jobPayloadColumn(payload: unknown): Result<JobTable['payload']> {
  try {
    const payloadText = canonicalJson(payload);
    return ok(sql`${payloadText}::jsonb` as unknown as JobTable['payload']);
  } catch (error) {
    if (error instanceof CanonicalJsonError) {
      return err(appError('validation_failed', 'job payload is not canonical JSON'));
    }
    throw error;
  }
}

async function findActiveByDedupeKey(
  trx: Transaction<Database>,
  kind: string,
  dedupeKey: string,
): Promise<{ id: string } | null> {
  const row = await trx
    .selectFrom('public.job')
    .select('id')
    .where('kind', '=', kind)
    .where('dedupe_key', '=', dedupeKey)
    .where('status', 'in', ['queued', 'running', 'retry_wait'])
    .executeTakeFirst();
  return row ?? null;
}

/** Builds the due-job claim SELECT shared by the queue and the job repository. */
export function buildClaimSelectQuery(
  db: Kysely<Database> | Transaction<Database>,
  input: ClaimJobsInput,
): SelectQueryBuilder<Database, 'public.job', Selectable<JobTable>> {
  let query = db
    .selectFrom('public.job')
    .selectAll()
    .where('status', 'in', ['queued', 'retry_wait'] satisfies ActiveJobStatus[])
    .where('run_at', '<=', input.now)
    .orderBy('run_at', 'asc')
    .limit(input.limit)
    .forUpdate()
    .skipLocked();
  if (input.kinds !== undefined && input.kinds.length > 0) {
    query = query.where('kind', 'in', [...input.kinds]);
  }
  return query;
}

/** Builds the claim SELECT for tests; executes the same filters as {@link PgJobQueue.claim}. */
export function compileClaimSelect(
  db: Kysely<Database>,
  input: ClaimJobsInput,
): {
  sql: string;
  parameters: readonly unknown[];
} {
  const compiled = buildClaimSelectQuery(db, input).compile();
  return { sql: compiled.sql.toLowerCase(), parameters: compiled.parameters };
}

/** SKIP LOCKED job queue adapter over the platform job table. */
export class PgJobQueue {
  private readonly db: Kysely<Database>;

  constructor(db: Kysely<Database>) {
    this.db = db;
  }

  async enqueue(tx: Tx, input: EnqueueJobInput): Promise<Result<EnqueueJobResult>> {
    const payloadResult = jobPayloadColumn(input.payload);
    if (!payloadResult.ok) {
      return payloadResult;
    }
    const trx = txOf(tx);
    const row: Insertable<JobTable> = {
      kind: input.kind,
      payload: payloadResult.value,
      status: 'queued',
      dedupe_key: input.dedupeKey ?? null,
      max_attempts: input.maxAttempts,
      run_at: input.runAt ?? new Date(),
    };
    try {
      if (input.dedupeKey === undefined) {
        const inserted = await trx
          .insertInto('public.job')
          .values(row)
          .returning('id')
          .executeTakeFirstOrThrow();
        return ok({ jobId: inserted.id, deduplicated: false });
      }

      const inserted = await trx
        .insertInto('public.job')
        .values(row)
        .onConflict((oc) =>
          oc
            .columns(['kind', 'dedupe_key'])
            .where('dedupe_key', 'is not', null)
            .where('status', 'in', ['queued', 'running', 'retry_wait'])
            .doNothing(),
        )
        .returning('id')
        .executeTakeFirst();
      if (inserted !== undefined) {
        return ok({ jobId: inserted.id, deduplicated: false });
      }
      const existing = await findActiveByDedupeKey(trx, input.kind, input.dedupeKey);
      if (existing === null) {
        return err(
          appError('conflict', 'dedupe insert conflicted without an active job for this key'),
        );
      }
      return ok({ jobId: existing.id, deduplicated: true });
    } catch (error) {
      return err(mapPgError(error));
    }
  }

  async claim(input: ClaimJobsInput): Promise<Result<readonly ClaimedJob[]>> {
    if (!Number.isInteger(input.limit) || input.limit < 1) {
      return err(appError('validation_failed', 'claim limit must be at least 1'));
    }
    const leaseExpiresAt = resolveLeaseExpiresAt(input);
    try {
      return await this.db.transaction().execute(async (trx) => {
        const due = await buildClaimSelectQuery(trx, input).execute();
        if (due.length === 0) {
          return ok([]);
        }
        const claimed: ClaimedJob[] = [];
        for (const job of due) {
          const attempts = job.attempts + 1;
          const updated = await trx
            .updateTable('public.job')
            .set({
              status: 'running',
              locked_by: input.workerId,
              lease_expires_at: leaseExpiresAt,
              attempts,
              updated_at: new Date(),
            } satisfies Updateable<JobTable>)
            .where('id', '=', job.id)
            .returningAll()
            .executeTakeFirstOrThrow();
          claimed.push({
            id: updated.id,
            kind: updated.kind,
            payload: updated.payload,
            status: 'running',
            attempts: updated.attempts,
            maxAttempts: updated.max_attempts,
            runAt: updated.run_at,
            lockedBy: updated.locked_by ?? input.workerId,
            leaseExpiresAt: updated.lease_expires_at ?? leaseExpiresAt,
          });
        }
        return ok(claimed);
      });
    } catch (error) {
      return err(mapPgError(error));
    }
  }

  async complete(jobId: string, workerId: string): Promise<Result<void>> {
    return this.transitionRunning(jobId, workerId, {
      status: 'succeeded',
      locked_by: null,
      lease_expires_at: null,
      finished_at: new Date(),
      last_error: null,
    });
  }

  async fail(jobId: string, workerId: string, input: FailJobInput): Promise<Result<void>> {
    const terminal =
      input.nextStatus === 'succeeded' ||
      input.nextStatus === 'dead' ||
      input.nextStatus === 'cancelled';
    const patch: Updateable<JobTable> = {
      status: input.nextStatus,
      locked_by: null,
      lease_expires_at: null,
      last_error: redactedLastError(input.error),
      updated_at: new Date(),
      ...(input.runAt !== undefined ? { run_at: input.runAt } : {}),
      ...(terminal ? { finished_at: new Date() } : {}),
    };
    return this.transitionRunning(jobId, workerId, patch);
  }

  async reclaimExpired(now: Date): Promise<Result<number>> {
    try {
      const reclaimed = await this.db
        .updateTable('public.job')
        .set({
          status: 'queued',
          locked_by: null,
          lease_expires_at: null,
          last_error: { message: redactSecrets('worker lease expired') },
          updated_at: new Date(),
        } satisfies Updateable<JobTable>)
        .where('status', '=', 'running')
        .where('lease_expires_at', '<', now)
        .returning('id')
        .execute();
      return ok(reclaimed.length);
    } catch (error) {
      return err(mapPgError(error));
    }
  }

  private async transitionRunning(
    jobId: string,
    workerId: string,
    patch: Updateable<JobTable>,
  ): Promise<Result<void>> {
    try {
      const updated = await this.db
        .updateTable('public.job')
        .set({ ...patch, updated_at: new Date() })
        .where('id', '=', jobId)
        .where('status', '=', 'running')
        .where('locked_by', '=', workerId)
        .returning('id')
        .executeTakeFirst();
      if (updated === undefined) {
        return err(appError('conflict', 'job is not locked by this worker'));
      }
      return ok(undefined);
    } catch (error) {
      return err(mapPgError(error));
    }
  }
}
