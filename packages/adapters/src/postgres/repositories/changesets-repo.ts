// SPDX-License-Identifier: Apache-2.0
/**
 * PostgreSQL staged-changeset repository on the review pool, the only role that writes `brain`.
 * A changeset's revisions stay invisible to readers until `publish` gives it a watermark, and a
 * revert appends a second watermark instead of deleting anything. Publish and revert take their
 * watermark from a sequence, so both must run in a transaction that first took the publish-order
 * lock: that serialises watermark assignment with commit order, and the repository refuses to
 * publish or revert a changeset in a transaction that did not take the lock.
 */

import type { Tx } from '@ambrosio/app-kit';
import type {
  ChangesetProposalOp,
  ChangesetRepository,
  ChangesetRevisionRef,
  ChangesetRow,
  ChangesetStatus,
  GateVerdictName,
  MirrorBacklogEntry,
} from '@ambrosio/app-knowledge';
import { appError, err, ok, type Iso8601, type Result } from '@ambrosio/kernel';
import { sql } from 'kysely';

import { txOf } from '../unit-of-work.js';
import { isHumanActor, isUuid } from './knowledge-rows.js';
import { errOf, isoOf } from './repository-support.js';

const PUBLISH_ORDER_LOCK_KEY = 'brain.changeset.publish_order';
const OPS: readonly string[] = [
  'ADD',
  'UPDATE',
  'DEPRECATE',
  'MERGE',
  'CORROBORATE',
  'SUPERSEDE',
  'CONTEST',
  'LINK',
];
const STATUSES: readonly string[] = ['staged', 'published', 'blocked', 'reverted', 'abandoned'];
const VERDICTS: readonly string[] = ['pass', 'quality_block', 'safety_block'];

const lockedTransactions = new WeakSet<Tx>();

type ChangesetDbRow = {
  id: string;
  status: string;
  gate_verdict: string | null;
  batch_hash: string;
  proposal_ids: string[];
  watermark: string | null;
  revert_watermark: string | null;
  staged_by: string;
  staged_at: Date | string;
};

const CHANGESET_COLUMNS = sql`
  c.id, c.status, c.gate_verdict, c.batch_hash, c.proposal_ids, c.watermark::text AS watermark,
  c.revert_watermark::text AS revert_watermark, c.staged_by, c.staged_at
`;

function isStatus(value: string): value is ChangesetStatus {
  return STATUSES.includes(value);
}

function isVerdict(value: string): value is GateVerdictName {
  return VERDICTS.includes(value);
}

function isOp(value: string): value is ChangesetProposalOp {
  return OPS.includes(value);
}

function numberOf(value: string | null): number | null {
  return value === null ? null : Number(value);
}

function rowOf(row: ChangesetDbRow): Result<ChangesetRow> {
  if (!isStatus(row.status) || (row.gate_verdict !== null && !isVerdict(row.gate_verdict))) {
    return err(appError('schema_mismatch', 'stored changeset has an unknown status or verdict'));
  }
  return ok({
    id: row.id,
    status: row.status,
    gateVerdict: row.gate_verdict,
    batchHash: row.batch_hash,
    proposalIds: row.proposal_ids,
    watermark: numberOf(row.watermark),
    revertWatermark: numberOf(row.revert_watermark),
    stagedBy: row.staged_by,
    stagedAt: isoOf(row.staged_at),
  });
}

function requireLocked(tx: Tx, operation: string): void {
  if (!lockedTransactions.has(tx)) {
    throw new Error(`${operation} needs lockPublishOrder first in the same transaction`);
  }
}

export class PgChangesetsRepository implements ChangesetRepository {
  async createStaged(
    tx: Tx,
    changeset: {
      readonly id: string;
      readonly batchHash: string;
      readonly proposalIds: readonly string[];
      readonly stagedAt: Iso8601;
      readonly stagedBy: string;
    },
  ): Promise<Result<void>> {
    if (!isUuid(changeset.id) || !changeset.proposalIds.every(isUuid)) {
      return err(appError('validation_failed', 'the changeset and proposal ids must be UUIDs'));
    }
    try {
      await sql`
        INSERT INTO brain.changeset (id, batch_hash, proposal_ids, status, staged_by, staged_at)
        VALUES (
          ${changeset.id}::uuid, ${changeset.batchHash}, ${[...changeset.proposalIds]}::uuid[],
          'staged', ${changeset.stagedBy}, ${changeset.stagedAt}::timestamptz
        )
      `.execute(txOf(tx));
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  async get(tx: Tx, id: string): Promise<Result<ChangesetRow | null>> {
    if (!isUuid(id)) {
      return ok(null);
    }
    try {
      const result = await sql<ChangesetDbRow>`
        SELECT ${CHANGESET_COLUMNS} FROM brain.changeset c WHERE c.id = ${id}::uuid
      `.execute(txOf(tx));
      const row = result.rows[0];
      return row === undefined ? ok(null) : rowOf(row);
    } catch (error) {
      return errOf(error);
    }
  }

  async listPendingPublish(tx: Tx, limit: number): Promise<Result<readonly string[]>> {
    if (!Number.isInteger(limit) || limit < 1) {
      return err(appError('validation_failed', 'the limit must be a positive integer'));
    }
    try {
      const result = await sql<{ id: string }>`
        SELECT c.id
        FROM brain.changeset c
        WHERE c.status = 'staged'
          AND (c.gate_verdict IS NULL OR c.gate_verdict = 'pass')
          AND (c.gate_lease_until IS NULL OR c.gate_lease_until <= clock_timestamp())
          AND coalesce(c.last_publish_error, '') NOT IN ('support_withdrawn', 'base_revision_changed')
        ORDER BY c.staged_at, c.id
        LIMIT ${limit}
      `.execute(txOf(tx));
      return ok(result.rows.map((row) => row.id));
    } catch (error) {
      return errOf(error);
    }
  }

  async renewGate(
    tx: Tx,
    id: string,
    input: { readonly token: string; readonly until: Iso8601; readonly now: Iso8601 },
  ): Promise<Result<boolean>> {
    if (!isUuid(id) || !isUuid(input.token)) {
      return ok(false);
    }
    try {
      const result = await sql<{ id: string }>`
        UPDATE brain.changeset
        SET gate_lease_until = ${input.until}::timestamptz
        WHERE id = ${id}::uuid
          AND status = 'staged'
          AND gate_lease_token = ${input.token}::uuid
        RETURNING id
      `.execute(txOf(tx));
      return ok(result.rows.length > 0);
    } catch (error) {
      return errOf(error);
    }
  }

  async abandon(
    tx: Tx,
    id: string,
    input: { readonly at: Iso8601; readonly reason: string },
  ): Promise<Result<void>> {
    if (!isUuid(id)) {
      return err(appError('not_found', 'the changeset does not exist'));
    }
    try {
      const db = txOf(tx);
      const updated = await sql<{ id: string }>`
        UPDATE brain.changeset
        SET status = 'abandoned', abandoned_at = ${input.at}::timestamptz,
            abandon_reason = ${input.reason}, gate_lease_token = NULL, gate_lease_until = NULL
        WHERE id = ${id}::uuid AND status IN ('staged', 'blocked')
        RETURNING id
      `.execute(db);
      if (updated.rows.length > 0) {
        return ok(undefined);
      }
      return await this.missingOrConflict(tx, id, 'changeset_state');
    } catch (error) {
      return errOf(error);
    }
  }

  async unitsWithStagedRevision(
    tx: Tx,
    unitIds: readonly string[],
  ): Promise<Result<readonly string[]>> {
    if (!unitIds.every(isUuid)) {
      return err(appError('validation_failed', 'the unit ids must be UUIDs'));
    }
    if (unitIds.length === 0) {
      return ok([]);
    }
    try {
      const result = await sql<{ unit_id: string }>`
        SELECT DISTINCT r.unit_id
        FROM brain.ku_revision r
        JOIN brain.changeset c ON c.id = r.changeset_id
        WHERE c.status = 'staged' AND r.unit_id = ANY (${[...unitIds]}::uuid[])
        ORDER BY r.unit_id
      `.execute(txOf(tx));
      return ok(result.rows.map((row) => row.unit_id));
    } catch (error) {
      return errOf(error);
    }
  }

  async proposalOps(tx: Tx, id: string): Promise<Result<readonly ChangesetProposalOp[]>> {
    if (!isUuid(id)) {
      return err(appError('not_found', 'the changeset does not exist'));
    }
    try {
      const result = await sql<{ op: string | null }>`
        SELECT p.op
        FROM brain.changeset c
        JOIN work.proposal p ON p.id = ANY (c.proposal_ids)
        WHERE c.id = ${id}::uuid
        ORDER BY p.id
      `.execute(txOf(tx));
      const ops: ChangesetProposalOp[] = [];
      for (const row of result.rows) {
        if (row.op !== null && isOp(row.op)) {
          ops.push(row.op);
        }
      }
      return ok(ops);
    } catch (error) {
      return errOf(error);
    }
  }

  async claimGate(
    tx: Tx,
    id: string,
    input: { readonly until: Iso8601; readonly now: Iso8601 },
  ): Promise<Result<{ readonly token: string } | null>> {
    if (!isUuid(id)) {
      return ok(null);
    }
    try {
      const result = await sql<{ token: string }>`
        UPDATE brain.changeset
        SET gate_lease_token = gen_random_uuid(), gate_lease_until = ${input.until}::timestamptz
        WHERE id = ${id}::uuid
          AND status = 'staged'
          AND (gate_lease_until IS NULL OR gate_lease_until <= ${input.now}::timestamptz)
        RETURNING gate_lease_token AS token
      `.execute(txOf(tx));
      const row = result.rows[0];
      return ok(row === undefined ? null : { token: row.token });
    } catch (error) {
      return errOf(error);
    }
  }

  /**
   * Revisions of the changeset, and revisions that restore it, that have no live evidence from a
   * non-synthetic source and are not authored by a human (a human origin needs a human actor).
   */
  async revisionsWithoutLiveSupport(tx: Tx, id: string): Promise<Result<readonly string[]>> {
    if (!isUuid(id)) {
      return ok([]);
    }
    try {
      const result = await sql<{ id: string; actor: string; origin: string }>`
        SELECT r.id, r.actor, r.origin
        FROM brain.ku_revision r
        WHERE (r.changeset_id = ${id}::uuid OR r.restores_changeset_id = ${id}::uuid)
          AND NOT EXISTS (
            SELECT 1
            FROM brain.ku_evidence e
            LEFT JOIN work.source s ON s.id = e.source_id
            WHERE e.revision_id = r.id
              AND e.withdrawn_at IS NULL
              AND s.authority_class IS DISTINCT FROM 'synthetic'
          )
        ORDER BY r.id
      `.execute(txOf(tx));
      return ok(
        result.rows
          .filter((row) => !(row.origin === 'human' && isHumanActor(row.actor)))
          .map((row) => row.id),
      );
    } catch (error) {
      return errOf(error);
    }
  }

  async recordPublishError(tx: Tx, id: string, code: string | null): Promise<Result<void>> {
    if (!isUuid(id)) {
      return err(appError('not_found', 'the changeset does not exist'));
    }
    try {
      const result = await sql<{ id: string }>`
        UPDATE brain.changeset SET last_publish_error = ${code}
        WHERE id = ${id}::uuid
        RETURNING id
      `.execute(txOf(tx));
      return result.rows.length > 0
        ? ok(undefined)
        : err(appError('not_found', 'the changeset does not exist'));
    } catch (error) {
      return errOf(error);
    }
  }

  async recordGate(
    tx: Tx,
    id: string,
    gate: {
      readonly token: string;
      readonly gateRunId: string;
      readonly verdict: GateVerdictName;
      readonly jevMinConf: number | null;
    },
  ): Promise<Result<void>> {
    if (!isUuid(id) || !isUuid(gate.token) || !isUuid(gate.gateRunId) || !isVerdict(gate.verdict)) {
      return err(appError('validation_failed', 'the gate record needs UUIDs and a known verdict'));
    }
    try {
      const updated = await sql<{ id: string }>`
        UPDATE brain.changeset
        SET gate_run_id = ${gate.gateRunId}::uuid,
            gate_verdict = ${gate.verdict},
            jev_min_conf = ${gate.jevMinConf},
            status = CASE WHEN ${gate.verdict} = 'pass' THEN status ELSE 'blocked' END,
            gate_lease_token = NULL,
            gate_lease_until = NULL
        WHERE id = ${id}::uuid
          AND status = 'staged'
          AND gate_verdict IS NULL
          AND gate_lease_token = ${gate.token}::uuid
        RETURNING id
      `.execute(txOf(tx));
      if (updated.rows.length > 0) {
        return ok(undefined);
      }
      return await this.missingOrConflict(tx, id, 'gate_lease_lost');
    } catch (error) {
      return errOf(error);
    }
  }

  async lockPublishOrder(tx: Tx): Promise<Result<void>> {
    try {
      await sql`
        SELECT pg_advisory_xact_lock(hashtextextended(${PUBLISH_ORDER_LOCK_KEY}, 0))
      `.execute(txOf(tx));
      lockedTransactions.add(tx);
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  async publish(
    tx: Tx,
    id: string,
    from: 'staged' | 'blocked',
    meta: {
      readonly at: Iso8601;
      readonly overrideReason?: string;
      readonly overrideApprovalId?: string;
    },
  ): Promise<Result<{ readonly watermark: number }>> {
    requireLocked(tx, 'publish');
    if (!isUuid(id)) {
      return err(appError('not_found', 'the changeset does not exist'));
    }
    if (meta.overrideApprovalId !== undefined && !isUuid(meta.overrideApprovalId)) {
      return err(appError('validation_failed', 'the override approval id must be a UUID'));
    }
    try {
      const db = txOf(tx);
      const current = await sql<{ status: string; gate_verdict: string | null }>`
        SELECT status, gate_verdict FROM brain.changeset WHERE id = ${id}::uuid FOR UPDATE
      `.execute(db);
      const row = current.rows[0];
      if (row === undefined) {
        return err(appError('not_found', 'the changeset does not exist'));
      }
      if (row.status !== from) {
        return err(
          appError('conflict', 'the changeset is not in the expected state', {
            reason: 'changeset_state',
          }),
        );
      }
      if (row.gate_verdict === null) {
        return err(appError('precondition_failed', 'the changeset has no gate verdict'));
      }
      if (row.gate_verdict === 'safety_block') {
        return err(appError('invariant_violated', 'a safety-blocked changeset is never published'));
      }
      const reason = meta.overrideReason?.trim() ?? '';
      if (
        row.gate_verdict === 'quality_block' &&
        (reason.length === 0 || meta.overrideApprovalId === undefined)
      ) {
        return err(
          appError(
            'invariant_violated',
            'a quality-blocked changeset needs an override reason and an approval',
          ),
        );
      }
      const published = await sql<{ watermark: string }>`
        UPDATE brain.changeset
        SET status = 'published',
            watermark = nextval('brain.changeset_watermark_seq'),
            published_at = ${meta.at}::timestamptz,
            override_reason = ${reason.length === 0 ? null : reason},
            override_approval_id = ${meta.overrideApprovalId ?? null}::uuid,
            gate_lease_token = NULL,
            gate_lease_until = NULL,
            last_publish_error = NULL
        WHERE id = ${id}::uuid AND status = ${from}
        RETURNING watermark::text AS watermark
      `.execute(db);
      const watermark = published.rows[0]?.watermark;
      return watermark === undefined
        ? err(
            appError('conflict', 'the changeset is not in the expected state', {
              reason: 'changeset_state',
            }),
          )
        : ok({ watermark: Number(watermark) });
    } catch (error) {
      return errOf(error);
    }
  }

  async markReverted(
    tx: Tx,
    id: string,
    at: Iso8601,
  ): Promise<Result<{ readonly revertWatermark: number }>> {
    requireLocked(tx, 'markReverted');
    if (!isUuid(id)) {
      return err(appError('not_found', 'the changeset does not exist'));
    }
    try {
      const updated = await sql<{ watermark: string }>`
        UPDATE brain.changeset
        SET status = 'reverted',
            revert_watermark = nextval('brain.changeset_watermark_seq'),
            reverted_at = ${at}::timestamptz
        WHERE id = ${id}::uuid AND status = 'published'
        RETURNING revert_watermark::text AS watermark
      `.execute(txOf(tx));
      const watermark = updated.rows[0]?.watermark;
      if (watermark !== undefined) {
        return ok({ revertWatermark: Number(watermark) });
      }
      return await this.missingOrConflict(tx, id, 'changeset_state');
    } catch (error) {
      return errOf(error);
    }
  }

  async syncUnitState(tx: Tx, unitIds: readonly string[]): Promise<Result<void>> {
    if (!unitIds.every(isUuid)) {
      return err(appError('validation_failed', 'the unit ids must be UUIDs'));
    }
    if (unitIds.length === 0) {
      return ok(undefined);
    }
    try {
      await sql`SELECT brain.sync_unit_state(${[...unitIds]}::uuid[])`.execute(txOf(tx));
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  async latestVisibleRevisionId(tx: Tx, unitId: string): Promise<Result<string | null>> {
    if (!isUuid(unitId)) {
      return ok(null);
    }
    try {
      const result = await sql<{ id: string }>`
        SELECT r.id
        FROM brain.visible_revisions_of(brain.current_watermark(), ARRAY[${unitId}]::uuid[]) r
        ORDER BY r.rev DESC
        LIMIT 1
      `.execute(txOf(tx));
      return ok(result.rows[0]?.id ?? null);
    } catch (error) {
      return errOf(error);
    }
  }

  async laterPublishedChangesetTouching(tx: Tx, id: string): Promise<Result<readonly string[]>> {
    if (!isUuid(id)) {
      return ok([]);
    }
    try {
      const result = await sql<{ id: string }>`
        SELECT later.id
        FROM brain.changeset own
        JOIN brain.changeset later ON later.status = 'published' AND later.watermark > own.watermark
        WHERE own.id = ${id}::uuid
          AND EXISTS (
            SELECT 1
            FROM brain.ku_revision mine
            JOIN brain.ku_revision theirs ON theirs.unit_id = mine.unit_id
            WHERE mine.changeset_id = own.id AND theirs.changeset_id = later.id
          )
        ORDER BY later.watermark
      `.execute(txOf(tx));
      return ok(result.rows.map((row) => row.id));
    } catch (error) {
      return errOf(error);
    }
  }

  async revisionsOf(tx: Tx, id: string): Promise<Result<readonly ChangesetRevisionRef[]>> {
    if (!isUuid(id)) {
      return ok([]);
    }
    try {
      const result = await sql<{
        unit_id: string;
        id: string;
        rev: number;
        parent_rev_id: string | null;
      }>`
        SELECT r.unit_id, r.id, r.rev, r.parent_rev_id
        FROM brain.ku_revision r
        WHERE r.changeset_id = ${id}::uuid
        ORDER BY r.unit_id, r.rev
      `.execute(txOf(tx));
      return ok(
        result.rows.map((row) => ({
          unitId: row.unit_id,
          revisionId: row.id,
          rev: row.rev,
          parentRevisionId: row.parent_rev_id,
        })),
      );
    } catch (error) {
      return errOf(error);
    }
  }

  async mirrorBacklog(
    tx: Tx,
    input: { readonly limit: number },
  ): Promise<Result<readonly MirrorBacklogEntry[]>> {
    if (!Number.isInteger(input.limit) || input.limit < 1) {
      return err(appError('validation_failed', 'the limit must be a positive integer'));
    }
    try {
      const result = await sql<{ id: string; mark: string; kind: 'publish' | 'revert' }>`
        WITH written AS (
          SELECT coalesce(max(written_watermark), 0) AS value FROM brain.mirror_state
        ),
        backlog AS (
          SELECT c.id, c.watermark AS mark, 'publish' AS kind
          FROM brain.changeset c, written
          WHERE c.status IN ('published', 'reverted') AND c.watermark > written.value
          UNION ALL
          SELECT c.id, c.revert_watermark AS mark, 'revert' AS kind
          FROM brain.changeset c, written
          WHERE c.status = 'reverted' AND c.revert_watermark > written.value
        )
        SELECT id, mark::text AS mark, kind
        FROM backlog
        ORDER BY backlog.mark
        LIMIT ${input.limit}
      `.execute(txOf(tx));
      return ok(
        result.rows.map((row) => ({
          changesetId: row.id,
          watermark: Number(row.mark),
          kind: row.kind,
        })),
      );
    } catch (error) {
      return errOf(error);
    }
  }

  async setWrittenWatermark(tx: Tx, watermark: number): Promise<Result<void>> {
    if (!Number.isSafeInteger(watermark) || watermark < 0) {
      return err(appError('validation_failed', 'the watermark must be a non-negative integer'));
    }
    try {
      const result = await sql<{ written_watermark: string }>`
        UPDATE brain.mirror_state
        SET written_watermark = GREATEST(written_watermark, ${watermark}::bigint), updated_at = now()
        WHERE singleton
        RETURNING written_watermark::text
      `.execute(txOf(tx));
      return result.rows.length > 0
        ? ok(undefined)
        : err(appError('invariant_violated', 'the mirror position row is missing'));
    } catch (error) {
      return errOf(error);
    }
  }

  async writtenWatermark(tx: Tx): Promise<Result<number>> {
    try {
      const result = await sql<{ value: string }>`
        SELECT coalesce(max(written_watermark), 0)::text AS value FROM brain.mirror_state
      `.execute(txOf(tx));
      return ok(Number(result.rows[0]?.value ?? '0'));
    } catch (error) {
      return errOf(error);
    }
  }

  async currentWatermark(tx: Tx): Promise<Result<number>> {
    try {
      const result = await sql<{ value: string }>`
        SELECT brain.current_watermark()::text AS value
      `.execute(txOf(tx));
      return ok(Number(result.rows[0]?.value ?? '0'));
    } catch (error) {
      return errOf(error);
    }
  }

  private async missingOrConflict(tx: Tx, id: string, reason: string): Promise<Result<never>> {
    const exists = await sql<{ id: string }>`
      SELECT id FROM brain.changeset WHERE id = ${id}::uuid
    `.execute(txOf(tx));
    return exists.rows.length === 0
      ? err(appError('not_found', 'the changeset does not exist'))
      : err(appError('conflict', 'the changeset is not in the expected state', { reason }));
  }
}
