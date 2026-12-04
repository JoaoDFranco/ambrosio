// SPDX-License-Identifier: Apache-2.0
/**
 * PostgreSQL Dream run state on the dream pool: the workspace lease with its fencing epoch, the
 * run rows and the per-stage checkpoints. Every checkpoint write is conditional on the lease
 * still holding the writer's epoch, checked inside the insert itself, so a holder that was
 * replaced can never record progress. A resumed run keeps its id and takes the new epoch.
 *
 * The run and checkpoint tables have no column for the workspace, the stages planned for the run,
 * the active time or the lease holder, so those facts travel as a small `run` document inside the
 * checkpoint state of every checkpoint row of the run. A run is therefore opened together with a
 * placeholder checkpoint for its first planned stage (batch index -1) that carries the document
 * until real batches replace it. A budget-stopped run is stored as paused and flagged in the
 * document.
 */

import type { Tx } from '@ambrosio/app-kit';
import type {
  ContestRecheckReader,
  DreamRunRepository,
  DreamRunRow,
  DreamRunStatus,
  DreamStage,
  PendingContestRef,
  StageCheckpoint,
} from '@ambrosio/app-knowledge';
import type { DreamExecutionMode } from '@ambrosio/domain-knowledge';
import {
  appError,
  assertNever,
  clampLimit,
  err,
  ok,
  type Iso8601,
  type Result,
} from '@ambrosio/kernel';
import { Type, type Static } from '@sinclair/typebox';
import { sql } from 'kysely';

import { txOf } from '../unit-of-work.js';
import { isUuid, requireWorkspace } from './knowledge-rows.js';
import { decodeStored, errOf, isoOf, jsonbOf } from './repository-support.js';

const PLACEHOLDER_HASH = `sha256:${'0'.repeat(64)}`;
const PLACEHOLDER_BATCH = -1;

const RunProfileSchema = Type.Object({
  workspaceId: Type.String(),
  scope: Type.Union([Type.String(), Type.Null()]),
  stagesPlanned: Type.Array(Type.Integer({ minimum: 1, maximum: 7 })),
  activeMs: Type.Number({ minimum: 0 }),
  holder: Type.String(),
  leaseExpiresAt: Type.String(),
  budgetStopped: Type.Boolean(),
});
type RunProfile = Static<typeof RunProfileSchema>;

type RunDbRow = {
  id: string;
  mode: string;
  lease_epoch: string;
  current_stage: number;
  status: string;
  started_at: Date | string;
  profile: unknown;
};

function storedMode(mode: DreamExecutionMode): string {
  switch (mode) {
    case 'local_wake':
      return 'wake_catchup';
    case 'manual':
      return 'manual_full';
    case 'cloud_worker':
      return 'cloud_worker';
    default:
      return assertNever(mode);
  }
}

function modeOf(stored: string): Result<DreamExecutionMode> {
  switch (stored) {
    case 'wake_catchup':
      return ok('local_wake');
    case 'manual_quick':
    case 'manual_full':
    case 'manual_stage':
      return ok('manual');
    case 'cloud_worker':
      return ok('cloud_worker');
    default:
      return err(appError('schema_mismatch', 'stored Dream run has an unknown mode'));
  }
}

function storedStatus(status: DreamRunStatus): 'running' | 'paused' | 'completed' | 'failed' {
  return status === 'budget_stopped' ? 'paused' : status;
}

function statusOf(stored: string, budgetStopped: boolean): Result<DreamRunStatus> {
  switch (stored) {
    case 'paused':
      return ok(budgetStopped ? 'budget_stopped' : 'paused');
    case 'running':
    case 'completed':
    case 'failed':
      return ok(stored);
    default:
      return err(appError('schema_mismatch', 'stored Dream run has an unknown status'));
  }
}

function stageOf(value: number): Result<DreamStage> {
  return value >= 1 && value <= 7
    ? ok(value as DreamStage)
    : err(appError('schema_mismatch', 'stored Dream stage is out of range'));
}

function runFromDb(row: RunDbRow): Result<DreamRunRow> {
  const profile = decodeStored(RunProfileSchema, row.profile, 'Dream run profile');
  if (!profile.ok) {
    return profile;
  }
  const mode = modeOf(row.mode);
  if (!mode.ok) {
    return mode;
  }
  const status = statusOf(row.status, profile.value.budgetStopped);
  if (!status.ok) {
    return status;
  }
  const stage = stageOf(row.current_stage);
  if (!stage.ok) {
    return stage;
  }
  const planned: DreamStage[] = [];
  for (const entry of profile.value.stagesPlanned) {
    const checked = stageOf(entry);
    if (!checked.ok) {
      return checked;
    }
    planned.push(checked.value);
  }
  return ok({
    id: row.id,
    workspaceId: profile.value.workspaceId,
    mode: mode.value,
    scope: profile.value.scope,
    stage: stage.value,
    stagesPlanned: planned,
    status: status.value,
    leaseEpoch: Number(row.lease_epoch),
    leaseHolder: profile.value.holder,
    leaseExpiresAt: profile.value.leaseExpiresAt,
    startedAt: isoOf(row.started_at),
    activeMs: profile.value.activeMs,
  });
}

/** The run row with the document carried by its lowest-numbered checkpoint row. */
const RUN_SELECT = sql`
  SELECT r.id, r.mode, r.lease_epoch::text AS lease_epoch, r.current_stage, r.status, r.started_at,
         p.checkpoint_state -> 'run' AS profile
  FROM work.dream_run r
  LEFT JOIN LATERAL (
    SELECT c.checkpoint_state
    FROM work.dream_stage_checkpoint c
    WHERE c.dream_run_id = r.id
    ORDER BY c.stage
    LIMIT 1
  ) p ON true
`;

async function loadRun(
  db: ReturnType<typeof txOf>,
  runId: string,
): Promise<Result<DreamRunRow | null>> {
  const result = await sql<RunDbRow>`${RUN_SELECT} WHERE r.id = ${runId}::uuid`.execute(db);
  const row = result.rows[0];
  return row === undefined ? ok(null) : runFromDb(row);
}

async function writeProfile(
  db: ReturnType<typeof txOf>,
  runId: string,
  profile: RunProfile,
): Promise<Result<void>> {
  const document = jsonbOf<unknown>(profile);
  if (!document.ok) {
    return document;
  }
  await sql`
    UPDATE work.dream_stage_checkpoint
    SET checkpoint_state = jsonb_set(checkpoint_state, '{run}', ${document.value}),
        updated_at = now()
    WHERE dream_run_id = ${runId}::uuid
  `.execute(db);
  return ok(undefined);
}

function checkStages(stages: readonly number[]): boolean {
  return (
    stages.length > 0 &&
    stages.every((stage) => Number.isInteger(stage) && stage >= 1 && stage <= 7)
  );
}

export class PgDreamCheckpointsRepository implements DreamRunRepository {
  async acquireLease(
    tx: Tx,
    input: {
      readonly workspaceId: string;
      readonly holder: string;
      readonly mode: DreamExecutionMode;
      readonly scope: string | null;
      readonly stagesPlanned: readonly DreamStage[];
      readonly resumeRunId: string | null;
      readonly ttlMs: number;
      readonly now: Iso8601;
    },
  ): Promise<Result<DreamRunRow | null>> {
    const workspace = requireWorkspace(input.workspaceId);
    if (!workspace.ok) {
      return workspace;
    }
    if (
      input.holder.trim().length === 0 ||
      !Number.isInteger(input.ttlMs) ||
      input.ttlMs < 1 ||
      !checkStages(input.stagesPlanned) ||
      (input.resumeRunId !== null && !isUuid(input.resumeRunId))
    ) {
      return err(
        appError('validation_failed', 'a lease needs a holder, a positive ttl and planned stages'),
      );
    }
    try {
      const db = txOf(tx);
      let resumed: DreamRunRow | null = null;
      if (input.resumeRunId !== null) {
        const found = await loadRun(db, input.resumeRunId);
        if (!found.ok) {
          return found;
        }
        if (found.value === null || found.value.workspaceId !== input.workspaceId) {
          return err(appError('not_found', 'the Dream run to resume does not exist'));
        }
        if (found.value.status === 'completed' || found.value.status === 'failed') {
          return err(
            appError('conflict', 'the Dream run already finished', { reason: 'run_finished' }),
          );
        }
        resumed = found.value;
      }
      const leased = await sql<{ lease_epoch: string; expires_at: Date | string }>`
        INSERT INTO work.dream_lease AS l (scope, lease_owner, lease_epoch, expires_at, acquired_at)
        VALUES (
          ${input.workspaceId}, ${input.holder}, 1,
          ${input.now}::timestamptz + (${input.ttlMs}::bigint * interval '1 millisecond'),
          ${input.now}::timestamptz
        )
        ON CONFLICT (scope) DO UPDATE
        SET lease_owner = EXCLUDED.lease_owner,
            lease_epoch = l.lease_epoch + 1,
            expires_at = EXCLUDED.expires_at,
            acquired_at = EXCLUDED.acquired_at
        WHERE l.expires_at <= ${input.now}::timestamptz OR l.lease_owner = ${input.holder}
        RETURNING l.lease_epoch::text AS lease_epoch, l.expires_at
      `.execute(db);
      const lease = leased.rows[0];
      if (lease === undefined) {
        return ok(null);
      }
      const profile: RunProfile = {
        workspaceId: input.workspaceId,
        scope: resumed === null ? input.scope : resumed.scope,
        stagesPlanned: [...(resumed === null ? input.stagesPlanned : resumed.stagesPlanned)],
        activeMs: resumed === null ? 0 : resumed.activeMs,
        holder: input.holder,
        leaseExpiresAt: isoOf(lease.expires_at),
        budgetStopped: false,
      };
      if (resumed !== null) {
        await sql`
          UPDATE work.dream_run
          SET lease_epoch = ${lease.lease_epoch}::bigint, status = 'running'
          WHERE id = ${resumed.id}::uuid
        `.execute(db);
        const written = await writeProfile(db, resumed.id, profile);
        if (!written.ok) {
          return written;
        }
        return loadRun(db, resumed.id);
      }
      const first = input.stagesPlanned[0] ?? 1;
      const opened = await sql<{ id: string }>`
        INSERT INTO work.dream_run (mode, lease_epoch, current_stage, status, started_at)
        VALUES (
          ${storedMode(input.mode)}, ${lease.lease_epoch}::bigint, ${first}::smallint, 'running',
          ${input.now}::timestamptz
        )
        RETURNING id
      `.execute(db);
      const runId = opened.rows[0]?.id;
      if (runId === undefined) {
        return err(appError('unavailable', 'the Dream run could not be read back'));
      }
      const document = jsonbOf<unknown>({ batchIndex: PLACEHOLDER_BATCH, run: profile });
      if (!document.ok) {
        return document;
      }
      await sql`
        INSERT INTO work.dream_stage_checkpoint (
          dream_run_id, stage, last_source_id, stage_output_hash, checkpoint_state, lease_epoch
        ) VALUES (
          ${runId}::uuid, ${first}::smallint, NULL, ${PLACEHOLDER_HASH}, ${document.value},
          ${lease.lease_epoch}::bigint
        )
      `.execute(db);
      return loadRun(db, runId);
    } catch (error) {
      return errOf(error);
    }
  }

  async renewLease(
    tx: Tx,
    input: {
      readonly runId: string;
      readonly holder: string;
      readonly epoch: number;
      readonly activeMs: number;
      readonly now: Iso8601;
      readonly ttlMs: number;
    },
  ): Promise<Result<boolean>> {
    if (
      !isUuid(input.runId) ||
      !Number.isInteger(input.epoch) ||
      !Number.isFinite(input.activeMs) ||
      input.activeMs < 0 ||
      !Number.isInteger(input.ttlMs) ||
      input.ttlMs < 1
    ) {
      return err(appError('validation_failed', 'a renewal needs a run id, an epoch and a ttl'));
    }
    try {
      const db = txOf(tx);
      const run = await loadRun(db, input.runId);
      if (!run.ok) {
        return run;
      }
      if (run.value === null || run.value.leaseEpoch !== input.epoch) {
        return ok(false);
      }
      const renewed = await sql<{ expires_at: Date | string }>`
        UPDATE work.dream_lease
        SET expires_at = ${input.now}::timestamptz + (${input.ttlMs}::bigint * interval '1 millisecond')
        WHERE scope = ${run.value.workspaceId}
          AND lease_owner = ${input.holder}
          AND lease_epoch = ${input.epoch}::bigint
          AND expires_at > ${input.now}::timestamptz
        RETURNING expires_at
      `.execute(db);
      const lease = renewed.rows[0];
      if (lease === undefined) {
        return ok(false);
      }
      const written = await writeProfile(db, input.runId, {
        workspaceId: run.value.workspaceId,
        scope: run.value.scope,
        stagesPlanned: [...run.value.stagesPlanned],
        activeMs: input.activeMs,
        holder: input.holder,
        leaseExpiresAt: isoOf(lease.expires_at),
        budgetStopped: run.value.status === 'budget_stopped',
      });
      return written.ok ? ok(true) : written;
    } catch (error) {
      return errOf(error);
    }
  }

  async commitCheckpoint(tx: Tx, checkpoint: StageCheckpoint): Promise<Result<void>> {
    if (
      !isUuid(checkpoint.runId) ||
      !Number.isInteger(checkpoint.batchIndex) ||
      checkpoint.batchIndex < 0 ||
      !Number.isInteger(checkpoint.leaseEpoch) ||
      checkpoint.stage < 1 ||
      checkpoint.stage > 7 ||
      (checkpoint.lastSourceId !== null && !isUuid(checkpoint.lastSourceId)) ||
      checkpoint.stageOutputHash.length === 0
    ) {
      return err(appError('validation_failed', 'the checkpoint is malformed'));
    }
    try {
      const db = txOf(tx);
      const written = await sql<{ dream_run_id: string }>`
        INSERT INTO work.dream_stage_checkpoint AS c (
          dream_run_id, stage, last_source_id, stage_output_hash, checkpoint_state, lease_epoch
        )
        SELECT ${checkpoint.runId}::uuid, ${checkpoint.stage}::smallint,
               ${checkpoint.lastSourceId}::uuid, ${checkpoint.stageOutputHash},
               jsonb_build_object('batchIndex', ${checkpoint.batchIndex}::int, 'run', p.profile),
               ${checkpoint.leaseEpoch}::bigint
        FROM (
          SELECT k.checkpoint_state -> 'run' AS profile
          FROM work.dream_stage_checkpoint k
          WHERE k.dream_run_id = ${checkpoint.runId}::uuid
          ORDER BY k.stage
          LIMIT 1
        ) p
        WHERE EXISTS (
          SELECT 1
          FROM work.dream_lease l
          JOIN work.dream_run r ON r.id = ${checkpoint.runId}::uuid
          WHERE l.scope = p.profile ->> 'workspaceId'
            AND l.lease_epoch = ${checkpoint.leaseEpoch}::bigint
            AND r.lease_epoch = l.lease_epoch
        )
        ON CONFLICT (dream_run_id, stage) DO UPDATE
        SET last_source_id = EXCLUDED.last_source_id,
            stage_output_hash = EXCLUDED.stage_output_hash,
            checkpoint_state = EXCLUDED.checkpoint_state,
            lease_epoch = EXCLUDED.lease_epoch,
            updated_at = now()
        RETURNING c.dream_run_id
      `.execute(db);
      if (written.rows.length === 0) {
        const known = await sql<{ id: string }>`
          SELECT id FROM work.dream_run WHERE id = ${checkpoint.runId}::uuid
        `.execute(db);
        return known.rows.length === 0
          ? err(appError('not_found', 'the Dream run does not exist'))
          : err(
              appError('conflict', 'the lease epoch is no longer current', {
                reason: 'stale_lease',
              }),
            );
      }
      await sql`
        UPDATE work.dream_run SET current_stage = ${checkpoint.stage}::smallint
        WHERE id = ${checkpoint.runId}::uuid
      `.execute(db);
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  async latestCheckpoint(tx: Tx, runId: string): Promise<Result<StageCheckpoint | null>> {
    if (!isUuid(runId)) {
      return ok(null);
    }
    try {
      const result = await sql<{
        stage: number;
        last_source_id: string | null;
        stage_output_hash: string;
        batch_index: number;
        lease_epoch: string;
      }>`
        SELECT c.stage, c.last_source_id, c.stage_output_hash,
               (c.checkpoint_state ->> 'batchIndex')::int AS batch_index,
               c.lease_epoch::text AS lease_epoch
        FROM work.dream_stage_checkpoint c
        WHERE c.dream_run_id = ${runId}::uuid
          AND (c.checkpoint_state ->> 'batchIndex')::int >= 0
        ORDER BY c.stage DESC
        LIMIT 1
      `.execute(txOf(tx));
      const row = result.rows[0];
      if (row === undefined) {
        return ok(null);
      }
      const stage = stageOf(row.stage);
      if (!stage.ok) {
        return stage;
      }
      return ok({
        runId,
        stage: stage.value,
        batchIndex: row.batch_index,
        lastSourceId: row.last_source_id,
        stageOutputHash: row.stage_output_hash,
        leaseEpoch: Number(row.lease_epoch),
      });
    } catch (error) {
      return errOf(error);
    }
  }

  async setStatus(
    tx: Tx,
    input: { readonly runId: string; readonly epoch: number; readonly status: DreamRunStatus },
  ): Promise<Result<void>> {
    if (!isUuid(input.runId) || !Number.isInteger(input.epoch)) {
      return err(appError('validation_failed', 'a status change needs a run id and an epoch'));
    }
    try {
      const db = txOf(tx);
      const run = await loadRun(db, input.runId);
      if (!run.ok) {
        return run;
      }
      if (run.value === null) {
        return err(appError('not_found', 'the Dream run does not exist'));
      }
      const finished = input.status === 'completed' || input.status === 'failed';
      const updated = await sql<{ id: string }>`
        UPDATE work.dream_run AS r
        SET status = ${storedStatus(input.status)},
            finished_at = CASE WHEN ${finished} THEN now() ELSE NULL END
        WHERE r.id = ${input.runId}::uuid
          AND r.lease_epoch = ${input.epoch}::bigint
          AND EXISTS (
            SELECT 1
            FROM work.dream_lease l
            WHERE l.scope = ${run.value.workspaceId}
              AND l.lease_epoch = ${input.epoch}::bigint
          )
        RETURNING r.id
      `.execute(db);
      if (updated.rows.length === 0) {
        return err(
          appError('conflict', 'the lease epoch is no longer current', { reason: 'stale_lease' }),
        );
      }
      const written = await writeProfile(db, input.runId, {
        workspaceId: run.value.workspaceId,
        scope: run.value.scope,
        stagesPlanned: [...run.value.stagesPlanned],
        activeMs: run.value.activeMs,
        holder: run.value.leaseHolder,
        leaseExpiresAt: run.value.leaseExpiresAt,
        budgetStopped: input.status === 'budget_stopped',
      });
      return written;
    } catch (error) {
      return errOf(error);
    }
  }

  async get(tx: Tx, runId: string): Promise<Result<DreamRunRow | null>> {
    if (!isUuid(runId)) {
      return ok(null);
    }
    try {
      return await loadRun(txOf(tx), runId);
    } catch (error) {
      return errOf(error);
    }
  }

  async list(tx: Tx, workspaceId: string, limit: number): Promise<Result<readonly DreamRunRow[]>> {
    const workspace = requireWorkspace(workspaceId);
    if (!workspace.ok) {
      return workspace;
    }
    try {
      const result = await sql<RunDbRow>`
        ${RUN_SELECT}
        WHERE p.checkpoint_state -> 'run' ->> 'workspaceId' = ${workspaceId}
        ORDER BY r.started_at DESC, r.id DESC
        LIMIT ${clampLimit(limit)}::int
      `.execute(txOf(tx));
      const rows: DreamRunRow[] = [];
      for (const row of result.rows) {
        const mapped = runFromDb(row);
        if (!mapped.ok) {
          return mapped;
        }
        rows.push(mapped.value);
      }
      return ok(rows);
    } catch (error) {
      return errOf(error);
    }
  }
}

/**
 * Dream-pool view of pending contests. The incumbent holds while the newest visible revision of
 * the unit keeps at least one live supporting evidence row whose source is not synthetic.
 */
export class PgContestRecheckReader implements ContestRecheckReader {
  async pendingFor(
    tx: Tx,
    unitIds: readonly string[],
  ): Promise<Result<readonly PendingContestRef[]>> {
    const ids = [...new Set(unitIds)].filter(isUuid).sort();
    if (ids.length === 0) {
      return ok([]);
    }
    try {
      const result = await sql<{ id: string; unit_id: string }>`
        SELECT id, unit_id
        FROM work.pending_contest
        WHERE status = 'pending' AND unit_id = ANY (${ids}::uuid[])
        ORDER BY created_at, id
      `.execute(txOf(tx));
      return ok(result.rows.map((row) => ({ contestId: row.id, incumbentUnitId: row.unit_id })));
    } catch (error) {
      return errOf(error);
    }
  }

  async incumbentHolds(tx: Tx, unitId: string): Promise<Result<boolean>> {
    if (!isUuid(unitId)) {
      return ok(false);
    }
    try {
      const result = await sql<{ holds: boolean }>`
        SELECT EXISTS (
          SELECT 1
          FROM brain.current_revision r
          JOIN brain.visible_evidence_now e ON e.revision_id = r.id
          LEFT JOIN work.source s ON s.id = e.source_id
          WHERE r.unit_id = ${unitId}::uuid
            AND e.withdrawn_at IS NULL
            AND e.stance = 'supports'
            AND COALESCE(s.authority_class, 'document') <> 'synthetic'
        ) AS holds
      `.execute(txOf(tx));
      return ok(result.rows[0]?.holds === true);
    } catch (error) {
      return errOf(error);
    }
  }
}
