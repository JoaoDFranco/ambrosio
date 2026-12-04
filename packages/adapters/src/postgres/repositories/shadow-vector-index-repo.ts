// SPDX-License-Identifier: Apache-2.0
/**
 * PostgreSQL vector index registry and ingest queue.
 *
 * The registry holds at most one active index per database, so a swap validates both rows first and
 * then flips them in the caller's transaction: either the promoted index becomes the only active one
 * or nothing changes. A rejected shadow is stored as a retired index flagged in its evaluation
 * metrics, and a rollback never restores such an index.
 *
 * The queue runs two lanes. Live jobs are claimed ahead of backfill jobs, a backfill job is claimed
 * only when no live job can be claimed, and one origin key is processed strictly in sequence order:
 * only the lowest unfinished sequence number of an origin is eligible. A job that failed three times
 * moves to the dead-letter table together with the locator of its input, never its content.
 */

import type { Tx } from '@ambrosio/app-kit';
import type {
  IndexRegistryRow,
  IndexStatus,
  IndexStorage,
  IngestJob,
  IngestLane,
  IngestQueue,
  VectorIndexRegistry,
} from '@ambrosio/app-knowledge';
import { appError, err, ok, type ErrorCode, type Iso8601, type Result } from '@ambrosio/kernel';
import { sql } from 'kysely';

import { txOf } from '../unit-of-work.js';
import { isUuid, requireWorkspace } from './knowledge-rows.js';
import { errOf } from './repository-support.js';

const LIVE_BATCH = 16;
const STALE_CLAIM_MINUTES = 10;
const DEAD_LETTER_ATTEMPTS = 3;
const DEAD_LETTER_STAGES: readonly string[] = ['parse', 'chunk_header', 'embed_batch', 'extract'];
const STORAGES: readonly IndexStorage[] = ['float32', 'halfvec', 'int8_binary_rescore'];

type RegistryDbRow = {
  id: string;
  workspace_id: string;
  model_profile: string;
  quantization: IndexStorage;
  status: Exclude<IndexStatus, 'rejected'>;
  rejected: boolean;
};

const REGISTRY_COLUMNS = sql`
  r.id, r.workspace_id, r.model_profile, r.quantization, r.status,
  COALESCE((r.eval_metrics ->> 'rejected')::boolean, false) AS rejected
`;

function registryRow(row: RegistryDbRow): IndexRegistryRow {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    modelProfile: row.model_profile,
    storage: row.quantization,
    status: row.status === 'retired' && row.rejected ? 'rejected' : row.status,
  };
}

export class PgVectorIndexRegistry implements VectorIndexRegistry {
  async active(tx: Tx, workspaceId: string): Promise<Result<IndexRegistryRow | null>> {
    const workspace = requireWorkspace(workspaceId);
    if (!workspace.ok) {
      return workspace;
    }
    try {
      const result = await sql<RegistryDbRow>`
        SELECT ${REGISTRY_COLUMNS} FROM brain.embedding_index_registry r
        WHERE r.workspace_id = ${workspaceId}::uuid AND r.status = 'active'
      `.execute(txOf(tx));
      const row = result.rows[0];
      return ok(row === undefined ? null : registryRow(row));
    } catch (error) {
      return errOf(error);
    }
  }

  async latestRetired(tx: Tx, workspaceId: string): Promise<Result<IndexRegistryRow | null>> {
    const workspace = requireWorkspace(workspaceId);
    if (!workspace.ok) {
      return workspace;
    }
    try {
      const result = await sql<RegistryDbRow>`
        SELECT ${REGISTRY_COLUMNS} FROM brain.embedding_index_registry r
        WHERE r.workspace_id = ${workspaceId}::uuid
          AND r.status = 'retired'
          AND r.activated_at IS NOT NULL
          AND COALESCE((r.eval_metrics ->> 'rejected')::boolean, false) = false
        ORDER BY r.retired_at DESC NULLS LAST, r.activated_at DESC, r.id
        LIMIT 1
      `.execute(txOf(tx));
      const row = result.rows[0];
      return ok(row === undefined ? null : registryRow(row));
    } catch (error) {
      return errOf(error);
    }
  }

  async createShadow(
    tx: Tx,
    row: { id: string; workspaceId: string; modelProfile: string; storage: IndexStorage },
  ): Promise<Result<void>> {
    const workspace = requireWorkspace(row.workspaceId);
    if (!workspace.ok) {
      return workspace;
    }
    if (!isUuid(row.id) || row.modelProfile.trim() === '' || !STORAGES.includes(row.storage)) {
      return err(
        appError('validation_failed', 'a shadow index needs an id, a profile and a storage mode'),
      );
    }
    try {
      await sql`
        INSERT INTO brain.embedding_index_registry (id, workspace_id, model_profile, quantization, status)
        VALUES (${row.id}::uuid, ${row.workspaceId}::uuid, ${row.modelProfile}, ${row.storage}, 'building_shadow')
      `.execute(txOf(tx));
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  async setStatus(tx: Tx, id: string, status: IndexStatus): Promise<Result<void>> {
    if (!isUuid(id)) {
      return err(appError('not_found', 'the index does not exist'));
    }
    try {
      const updated = await sql<{ id: string }>`
        UPDATE brain.embedding_index_registry
        SET status = CASE WHEN ${status} = 'rejected' THEN 'retired' ELSE ${status} END,
            eval_metrics = CASE
              WHEN ${status} = 'rejected'
                THEN COALESCE(eval_metrics, '{}'::jsonb) || '{"rejected": true}'::jsonb
              ELSE eval_metrics
            END,
            activated_at = CASE WHEN ${status} = 'active' THEN now() ELSE activated_at END,
            retired_at = CASE WHEN ${status} IN ('retired', 'rejected') THEN now() ELSE retired_at END
        WHERE id = ${id}::uuid
        RETURNING id
      `.execute(txOf(tx));
      return updated.rows[0] === undefined
        ? err(appError('not_found', 'the index does not exist'))
        : ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  async swap(
    tx: Tx,
    input: { workspaceId: string; promoteId: string; retireId: string | null },
  ): Promise<Result<void>> {
    const workspace = requireWorkspace(input.workspaceId);
    if (!workspace.ok) {
      return workspace;
    }
    if (!isUuid(input.promoteId) || (input.retireId !== null && !isUuid(input.retireId))) {
      return err(appError('validation_failed', 'a swap needs index UUIDs'));
    }
    if (input.promoteId === input.retireId) {
      return err(appError('validation_failed', 'an index cannot replace itself'));
    }
    try {
      const db = txOf(tx);
      const locked = await sql<{ id: string; status: string; rejected: boolean }>`
        SELECT r.id, r.status, COALESCE((r.eval_metrics ->> 'rejected')::boolean, false) AS rejected
        FROM brain.embedding_index_registry r
        WHERE r.workspace_id = ${input.workspaceId}::uuid AND r.status = 'active'
           OR r.id = ${input.promoteId}::uuid
        ORDER BY r.id
        FOR UPDATE
      `.execute(db);
      const promote = locked.rows.find((row) => row.id === input.promoteId);
      const actives = locked.rows.filter((row) => row.status === 'active');
      if (promote === undefined) {
        return err(appError('not_found', 'the index to promote does not exist'));
      }
      if (promote.status === 'active' || promote.status === 'building_shadow' || promote.rejected) {
        return err(
          appError('conflict', 'the index is not ready to be promoted', {
            reason: 'index_not_promotable',
          }),
        );
      }
      const expectedActive = input.retireId === null ? [] : [input.retireId];
      if (
        actives.length !== expectedActive.length ||
        actives.some((row, position) => row.id !== expectedActive[position])
      ) {
        return err(
          appError('conflict', 'the active index is not the one being replaced', {
            reason: 'active_index_changed',
          }),
        );
      }
      if (input.retireId !== null) {
        await sql`
          UPDATE brain.embedding_index_registry
          SET status = 'retired', retired_at = now()
          WHERE id = ${input.retireId}::uuid
        `.execute(db);
      }
      await sql`
        UPDATE brain.embedding_index_registry
        SET status = 'active', activated_at = now(), retired_at = NULL
        WHERE id = ${input.promoteId}::uuid
      `.execute(db);
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }
}

type JobDbRow = {
  id: string;
  workspace_id: string;
  lane: IngestLane;
  origin_key: string;
  source_id: string;
  seq: string | number;
  attempts: number;
};

function jobFromRow(row: JobDbRow): IngestJob {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    lane: row.lane,
    originKey: row.origin_key,
    sourceId: row.source_id,
    seq: Number(row.seq),
    attempts: row.attempts,
  };
}

export class PgIngestQueue implements IngestQueue {
  async nextSeq(tx: Tx, workspaceId: string, originKey: string): Promise<Result<number>> {
    const workspace = requireWorkspace(workspaceId);
    if (!workspace.ok) {
      return workspace;
    }
    try {
      const result = await sql<{ next: string | number }>`
        SELECT COALESCE(MAX(seq) + 1, 0) AS next
        FROM work.ingest_job
        WHERE workspace_id = ${workspaceId}::uuid AND origin_key = ${originKey}
      `.execute(txOf(tx));
      return ok(Number(result.rows[0]?.next ?? 0));
    } catch (error) {
      return errOf(error);
    }
  }

  async enqueue(
    tx: Tx,
    job: {
      id: string;
      workspaceId: string;
      lane: IngestLane;
      originKey: string;
      sourceId: string;
      seq: number;
    },
  ): Promise<Result<void>> {
    const workspace = requireWorkspace(job.workspaceId);
    if (!workspace.ok) {
      return workspace;
    }
    if (
      !isUuid(job.id) ||
      !isUuid(job.sourceId) ||
      job.originKey === '' ||
      !Number.isInteger(job.seq) ||
      job.seq < 0
    ) {
      return err(
        appError('validation_failed', 'a job needs UUIDs, an origin key and a sequence number'),
      );
    }
    try {
      await sql`
        INSERT INTO work.ingest_job (id, workspace_id, source_id, lane, origin_key, seq)
        VALUES (${job.id}::uuid, ${job.workspaceId}::uuid, ${job.sourceId}::uuid, ${job.lane},
                ${job.originKey}, ${job.seq})
      `.execute(txOf(tx));
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  async claimNext(
    tx: Tx,
    input: { workspaceId: string; now: Iso8601; maxBackfill: number },
  ): Promise<Result<readonly IngestJob[]>> {
    const workspace = requireWorkspace(input.workspaceId);
    if (!workspace.ok) {
      return workspace;
    }
    if (!Number.isInteger(input.maxBackfill) || input.maxBackfill < 0) {
      return err(appError('validation_failed', 'maxBackfill must be a non-negative whole number'));
    }
    try {
      const live = await this.claimLane(tx, input.workspaceId, 'live', input.now, LIVE_BATCH);
      if (live.length > 0 || input.maxBackfill === 0) {
        return ok(live);
      }
      return ok(
        await this.claimLane(tx, input.workspaceId, 'backfill', input.now, input.maxBackfill),
      );
    } catch (error) {
      return errOf(error);
    }
  }

  private async claimLane(
    tx: Tx,
    workspaceId: string,
    lane: IngestLane,
    now: Iso8601,
    limit: number,
  ): Promise<readonly IngestJob[]> {
    const result = await sql<JobDbRow>`
      WITH eligible AS (
        SELECT j.id
        FROM work.ingest_job j
        WHERE j.workspace_id = ${workspaceId}::uuid
          AND j.lane = ${lane}
          AND j.stage NOT IN ('done', 'dlq')
          AND (j.claimed_at IS NULL
               OR j.claimed_at <= ${now}::timestamptz - make_interval(mins => ${STALE_CLAIM_MINUTES}))
          AND (j.not_before IS NULL OR j.not_before <= ${now}::timestamptz)
          AND NOT EXISTS (
            SELECT 1 FROM work.ingest_job earlier
            WHERE earlier.workspace_id = j.workspace_id
              AND earlier.origin_key = j.origin_key
              AND earlier.seq < j.seq
              AND earlier.stage NOT IN ('done', 'dlq')
          )
        ORDER BY j.created_at, j.seq, j.id
        LIMIT ${limit}::int
        FOR UPDATE OF j SKIP LOCKED
      )
      UPDATE work.ingest_job j
      SET claimed_at = ${now}::timestamptz, updated_at = ${now}::timestamptz
      FROM eligible
      WHERE j.id = eligible.id
      RETURNING j.id, j.workspace_id, j.lane, j.origin_key, j.source_id, j.seq, j.attempts
    `.execute(txOf(tx));
    return result.rows
      .map(jobFromRow)
      .sort((left, right) => left.originKey.localeCompare(right.originKey) || left.seq - right.seq);
  }

  async recordAttempt(
    tx: Tx,
    input: { jobId: string; attempt: number; error: ErrorCode; nextAt: Iso8601 },
  ): Promise<Result<void>> {
    if (!isUuid(input.jobId) || !Number.isInteger(input.attempt) || input.attempt < 1) {
      return err(appError('validation_failed', 'an attempt needs a job UUID and a positive count'));
    }
    try {
      const updated = await sql<{ id: string }>`
        UPDATE work.ingest_job
        SET attempts = ${input.attempt}, last_error = ${input.error},
            not_before = ${input.nextAt}::timestamptz, claimed_at = NULL, updated_at = now()
        WHERE id = ${input.jobId}::uuid AND stage NOT IN ('done', 'dlq')
        RETURNING id
      `.execute(txOf(tx));
      return updated.rows[0] === undefined
        ? err(appError('not_found', 'the job is not waiting for an attempt'))
        : ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  async deadLetter(
    tx: Tx,
    input: { jobId: string; stage: string; error: ErrorCode; payloadRef: string; at: Iso8601 },
  ): Promise<Result<void>> {
    if (
      !isUuid(input.jobId) ||
      !DEAD_LETTER_STAGES.includes(input.stage) ||
      input.payloadRef === ''
    ) {
      return err(
        appError('validation_failed', 'a dead letter needs a job, a stage and an input locator'),
      );
    }
    try {
      const db = txOf(tx);
      const job = await sql<{ attempts: number }>`
        SELECT attempts FROM work.ingest_job
        WHERE id = ${input.jobId}::uuid AND stage NOT IN ('done', 'dlq')
        FOR UPDATE
      `.execute(db);
      const stored = job.rows[0];
      if (stored === undefined) {
        return err(appError('not_found', 'the job is not waiting for an attempt'));
      }
      if (stored.attempts < DEAD_LETTER_ATTEMPTS) {
        return err(
          appError('validation_failed', 'a job is dead-lettered only after three failed attempts'),
        );
      }
      await sql`
        INSERT INTO work.ingest_dlq (job_id, stage, attempts, last_error, payload_ref, failed_at)
        VALUES (${input.jobId}::uuid, ${input.stage}, ${stored.attempts}, ${input.error},
                ${input.payloadRef}, ${input.at}::timestamptz)
      `.execute(db);
      await sql`
        UPDATE work.ingest_job
        SET stage = 'dlq', last_error = ${input.error}, claimed_at = NULL,
            updated_at = ${input.at}::timestamptz
        WHERE id = ${input.jobId}::uuid
      `.execute(db);
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  async replay(tx: Tx, dlqIds: readonly string[]): Promise<Result<number>> {
    if (dlqIds.some((id) => !isUuid(id))) {
      return err(appError('validation_failed', 'dead-letter ids must be UUIDs'));
    }
    if (dlqIds.length === 0) {
      return ok(0);
    }
    try {
      const result = await sql<{ id: string }>`
        WITH picked AS (
          SELECT d.id, d.job_id, d.stage
          FROM work.ingest_dlq d
          JOIN work.ingest_job j ON j.id = d.job_id AND j.stage = 'dlq'
          WHERE d.id = ANY (${[...dlqIds]}::uuid[]) AND d.replayed_at IS NULL
          FOR UPDATE OF d
        ),
        marked AS (
          UPDATE work.ingest_dlq d SET replayed_at = now()
          FROM picked WHERE d.id = picked.id
          RETURNING d.id
        )
        UPDATE work.ingest_job j
        SET stage = picked.stage, attempts = 0, last_error = NULL, not_before = NULL,
            claimed_at = NULL, updated_at = now()
        FROM picked
        WHERE j.id = picked.job_id
        RETURNING j.id
      `.execute(txOf(tx));
      return ok(result.rows.length);
    } catch (error) {
      return errOf(error);
    }
  }

  async complete(tx: Tx, jobId: string): Promise<Result<void>> {
    if (!isUuid(jobId)) {
      return err(appError('not_found', 'the job does not exist'));
    }
    try {
      const updated = await sql<{ id: string }>`
        UPDATE work.ingest_job
        SET stage = 'done', claimed_at = NULL, last_error = NULL, updated_at = now()
        WHERE id = ${jobId}::uuid AND stage <> 'dlq'
        RETURNING id
      `.execute(txOf(tx));
      return updated.rows[0] === undefined
        ? err(appError('not_found', 'the job does not exist'))
        : ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }
}
