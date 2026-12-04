// SPDX-License-Identifier: Apache-2.0
/**
 * PostgreSQL outcome use ledger. Rows are appended on the application pool and name a unit, a work
 * item, a run and a check; no column names a person. The verification stamp is the only write that
 * moves a unit's last-verified time, and it runs on the metadata pool behind a proof guard: the
 * stamp lands only while a passed ledger row of that run and check kind exists. Using a unit (a
 * retrieval or a citation) never adds evidence and never touches the stamp.
 */

import type { Tx } from '@ambrosio/app-kit';
import type {
  IndependentCheckKind,
  UseLedgerRepository,
  UseLedgerRowV2,
  VerifiedStampWriter,
} from '@ambrosio/app-knowledge';
import { appError, err, ok, type Iso8601, type Result } from '@ambrosio/kernel';
import { USE_CHECK_KINDS } from '@ambrosio/schemas';
import { sql } from 'kysely';

import { txOf } from '../unit-of-work.js';
import { isUuid } from './knowledge-rows.js';
import { errOf } from './repository-support.js';

function isCheckKind(value: string): value is IndependentCheckKind {
  return (USE_CHECK_KINDS as readonly string[]).includes(value);
}

/**
 * Ledger rows on the application pool. The application role cannot read the ledger, so
 * deduplication rests on the table's unique key of unit and run: a row is ignored when the unit
 * already has one for the same run, so retries never count twice. Distinct runs of one work item
 * are separate evidence rows.
 */
export class PgUseLedgerRepository implements UseLedgerRepository {
  async insertIfAbsent(
    tx: Tx,
    row: UseLedgerRowV2,
  ): Promise<Result<{ readonly inserted: boolean }>> {
    if (!isUuid(row.unitId) || !isUuid(row.workItemId) || !isUuid(row.runId)) {
      return err(appError('validation_failed', 'the ledger ids must be UUIDs'));
    }
    if (!isCheckKind(row.checkKind)) {
      return err(appError('validation_failed', 'the check kind is not supported'));
    }
    try {
      const db = txOf(tx);
      const result = await sql`
        INSERT INTO work.use_ledger (
          unit_id, work_item_id, run_id, sha, passed, check_kind, recorded_at
        )
        VALUES (
          ${row.unitId}::uuid, ${row.workItemId}::uuid, ${row.runId}::uuid, ${row.sha},
          ${row.passed}, ${row.checkKind}, ${row.recordedAt}::timestamptz
        )
        ON CONFLICT (unit_id, run_id) DO NOTHING
      `.execute(db);
      return ok({ inserted: Number(result.numAffectedRows ?? 0) > 0 });
    } catch (error) {
      return errOf(error);
    }
  }

  /** Passing rows recorded at or after `sinceIso`, counted independently of the check kind. */
  async passesWithin(tx: Tx, unitId: string, sinceIso: Iso8601): Promise<Result<number>> {
    if (!isUuid(unitId)) {
      return ok(0);
    }
    try {
      const result = await sql<{ passes: string }>`
        SELECT count(*)::text AS passes
        FROM work.use_ledger l
        WHERE l.unit_id = ${unitId}::uuid
          AND l.passed
          AND l.recorded_at >= ${sinceIso}::timestamptz
      `.execute(txOf(tx));
      return ok(Number(result.rows[0]?.passes ?? '0'));
    } catch (error) {
      return errOf(error);
    }
  }
}

/** The verification stamp on the metadata pool; the proof is checked inside the statement. */
export class PgVerifiedStampWriter implements VerifiedStampWriter {
  async stampLastVerified(
    tx: Tx,
    unitId: string,
    at: Iso8601,
    proof: { readonly runId: string; readonly checkKind: IndependentCheckKind },
  ): Promise<Result<void>> {
    if (!isUuid(unitId) || !isUuid(proof.runId)) {
      return err(appError('validation_failed', 'the stamp ids must be UUIDs'));
    }
    if (!isCheckKind(proof.checkKind)) {
      return err(appError('validation_failed', 'the check kind is not supported'));
    }
    try {
      const db = txOf(tx);
      const updated = await sql<{ id: string }>`
        UPDATE brain.knowledge_unit u
        SET last_verified_at = ${at}::timestamptz, updated_at = ${at}::timestamptz
        WHERE u.id = ${unitId}::uuid
          AND (u.last_verified_at IS NULL OR u.last_verified_at < ${at}::timestamptz)
          AND EXISTS (
            SELECT 1
            FROM work.use_ledger l
            WHERE l.unit_id = u.id
              AND l.run_id = ${proof.runId}::uuid
              AND l.check_kind = ${proof.checkKind}
              AND l.passed
          )
        RETURNING u.id
      `.execute(db);
      if (updated.rows.length > 0) {
        return ok(undefined);
      }
      const proven = await sql<{ unit_exists: boolean; proof_exists: boolean }>`
        SELECT
          EXISTS (SELECT 1 FROM brain.knowledge_unit WHERE id = ${unitId}::uuid) AS unit_exists,
          EXISTS (
            SELECT 1
            FROM work.use_ledger l
            WHERE l.unit_id = ${unitId}::uuid
              AND l.run_id = ${proof.runId}::uuid
              AND l.check_kind = ${proof.checkKind}
              AND l.passed
          ) AS proof_exists
      `.execute(db);
      const state = proven.rows[0];
      if (state === undefined || !state.unit_exists) {
        return err(appError('not_found', 'the unit does not exist'));
      }
      return state.proof_exists
        ? ok(undefined)
        : err(
            appError(
              'precondition_failed',
              'the stamp needs a passed independent check recorded for the run',
            ),
          );
    } catch (error) {
      return errOf(error);
    }
  }
}
