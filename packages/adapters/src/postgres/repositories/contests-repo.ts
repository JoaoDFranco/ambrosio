// SPDX-License-Identifier: Apache-2.0
/**
 * PostgreSQL pending-contest repository on the review pool. A unit has at most one pending or open
 * contest, enforced by a partial unique index, and the repository writes no `brain` row: the opening
 * rule and the disputed mark of the incumbent belong to the contest service. There is no batch
 * resolve; every status change names one row and is a compare-and-set on the expected state.
 */

import type { Tx } from '@ambrosio/app-kit';
import type {
  ContestObservation,
  ContestStatus,
  PendingContestRepository,
  PendingContestRow,
  RecordObservationResult,
} from '@ambrosio/app-knowledge';
import { appError, clampLimit, err, ok, type Iso8601, type Result } from '@ambrosio/kernel';
import { sql } from 'kysely';

import { txOf } from '../unit-of-work.js';
import { isUuid } from './knowledge-rows.js';
import { errOf, isoOf, jsonbOf } from './repository-support.js';

const STATUSES: readonly ContestStatus[] = ['pending', 'open', 'rejected', 'resolved'];

type ContestDbRow = {
  id: string;
  unit_id: string;
  challenger: unknown;
  observations: unknown;
  status: string;
  opened_at: Date | string | null;
  last_recheck_at: Date | string | null;
  resolution_changeset_id: string | null;
};

const CONTEST_COLUMNS = sql`
  c.id, c.unit_id, c.challenger, c.observations, c.status, c.opened_at, c.last_recheck_at,
  c.resolution_changeset_id
`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function observationOf(value: unknown): ContestObservation | null {
  if (!isRecord(value)) {
    return null;
  }
  const { originKey, observedDay, baseSha, synthetic, proposalId, assertionHash } = value;
  if (
    typeof originKey !== 'string' ||
    typeof observedDay !== 'string' ||
    (baseSha !== null && typeof baseSha !== 'string') ||
    typeof synthetic !== 'boolean' ||
    typeof proposalId !== 'string' ||
    typeof assertionHash !== 'string'
  ) {
    return null;
  }
  return { originKey, observedDay, baseSha, synthetic, proposalId, assertionHash };
}

function rowFromDb(row: ContestDbRow): Result<PendingContestRow> {
  const status = STATUSES.find((candidate) => candidate === row.status);
  const challenger = isRecord(row.challenger) ? row.challenger : null;
  if (
    status === undefined ||
    challenger === null ||
    typeof challenger['proposalId'] !== 'string' ||
    typeof challenger['assertionHash'] !== 'string' ||
    !Array.isArray(row.observations)
  ) {
    return err(appError('schema_mismatch', 'stored contest does not match its shape'));
  }
  const observations: ContestObservation[] = [];
  for (const entry of row.observations as readonly unknown[]) {
    const observation = observationOf(entry);
    if (observation === null) {
      return err(
        appError('schema_mismatch', 'stored contest observation does not match its shape'),
      );
    }
    observations.push(observation);
  }
  return ok({
    id: row.id,
    unitId: row.unit_id,
    challengerProposalId: challenger['proposalId'],
    assertionHash: challenger['assertionHash'],
    status,
    observations,
    openedAt: row.opened_at === null ? null : isoOf(row.opened_at),
    lastRecheckAt: row.last_recheck_at === null ? null : isoOf(row.last_recheck_at),
    resolutionChangesetId: row.resolution_changeset_id,
  });
}

function sameSighting(left: ContestObservation, right: ContestObservation): boolean {
  return (
    left.originKey === right.originKey &&
    left.observedDay === right.observedDay &&
    left.baseSha === right.baseSha
  );
}

const CONTEST_STATE_CONFLICT = 'the contest is not in the expected state';

export class PgContestsRepository implements PendingContestRepository {
  async recordObservation(
    tx: Tx,
    input: {
      readonly unitId: string;
      readonly challengerProposalId: string;
      readonly observation: ContestObservation;
    },
  ): Promise<Result<RecordObservationResult>> {
    if (!isUuid(input.unitId)) {
      return err(appError('validation_failed', 'the contest unit id must be a UUID'));
    }
    const observation = jsonbOf<unknown>(input.observation);
    const challenger = jsonbOf<unknown>({
      proposalId: input.challengerProposalId,
      assertionHash: input.observation.assertionHash,
    });
    const initial = jsonbOf<unknown>([input.observation]);
    if (!observation.ok) {
      return observation;
    }
    if (!challenger.ok) {
      return challenger;
    }
    if (!initial.ok) {
      return initial;
    }
    try {
      const db = txOf(tx);
      const selectActive = (): Promise<{ rows: ContestDbRow[] }> =>
        sql<ContestDbRow>`
          SELECT ${CONTEST_COLUMNS}
          FROM work.pending_contest c
          WHERE c.unit_id = ${input.unitId}::uuid AND c.status IN ('pending', 'open')
          FOR UPDATE
        `.execute(db);

      let active = (await selectActive()).rows[0];
      if (active === undefined) {
        const created = await sql<ContestDbRow>`
          INSERT INTO work.pending_contest AS c (unit_id, challenger, observations)
          VALUES (${input.unitId}::uuid, ${challenger.value}, ${initial.value})
          ON CONFLICT (unit_id) WHERE status IN ('pending', 'open') DO NOTHING
          RETURNING ${CONTEST_COLUMNS}
        `.execute(db);
        const inserted = created.rows[0];
        if (inserted !== undefined) {
          const mapped = rowFromDb(inserted);
          return mapped.ok ? ok({ row: mapped.value, merged: false }) : mapped;
        }
        active = (await selectActive()).rows[0];
        if (active === undefined) {
          return err(appError('unavailable', 'the contest row could not be read back'));
        }
      }

      const current = rowFromDb(active);
      if (!current.ok) {
        return current;
      }
      if (current.value.assertionHash !== input.observation.assertionHash) {
        return ok({ conflict: 'contest_already_open', rowId: current.value.id });
      }
      if (current.value.observations.some((known) => sameSighting(known, input.observation))) {
        return ok({ row: current.value, merged: true });
      }
      const merged = await sql<ContestDbRow>`
        UPDATE work.pending_contest AS c
        SET observations = c.observations || jsonb_build_array(${observation.value})
        WHERE c.id = ${current.value.id}::uuid
        RETURNING ${CONTEST_COLUMNS}
      `.execute(db);
      const updated = merged.rows[0];
      if (updated === undefined) {
        return err(appError('unavailable', 'the contest update returned no row'));
      }
      const mapped = rowFromDb(updated);
      return mapped.ok ? ok({ row: mapped.value, merged: true }) : mapped;
    } catch (error) {
      return errOf(error);
    }
  }

  async get(tx: Tx, id: string): Promise<Result<PendingContestRow | null>> {
    if (!isUuid(id)) {
      return ok(null);
    }
    try {
      const result = await sql<ContestDbRow>`
        SELECT ${CONTEST_COLUMNS} FROM work.pending_contest c WHERE c.id = ${id}::uuid
      `.execute(txOf(tx));
      const row = result.rows[0];
      if (row === undefined) {
        return ok(null);
      }
      return rowFromDb(row);
    } catch (error) {
      return errOf(error);
    }
  }

  async setStatus(
    tx: Tx,
    id: string,
    status: 'open' | 'rejected' | 'resolved',
    at: Iso8601,
  ): Promise<Result<void>> {
    if (!isUuid(id)) {
      return err(appError('not_found', 'the contest does not exist'));
    }
    const expected = status === 'resolved' ? 'open' : 'pending';
    try {
      const db = txOf(tx);
      const updated = await sql<{ id: string }>`
        UPDATE work.pending_contest
        SET status = ${status},
            opened_at = CASE WHEN ${status} = 'open' THEN ${at}::timestamptz ELSE opened_at END
        WHERE id = ${id}::uuid AND status = ${expected}
        RETURNING id
      `.execute(db);
      if (updated.rows.length > 0) {
        return ok(undefined);
      }
      const exists = await sql<{ id: string }>`
        SELECT id FROM work.pending_contest WHERE id = ${id}::uuid
      `.execute(db);
      return exists.rows.length === 0
        ? err(appError('not_found', 'the contest does not exist'))
        : err(appError('conflict', CONTEST_STATE_CONFLICT, { reason: 'contest_state' }));
    } catch (error) {
      return errOf(error);
    }
  }

  async lockForResolve(
    tx: Tx,
    id: string,
  ): Promise<
    Result<{
      readonly id: string;
      readonly unitId: string;
      readonly challengerProposalIds: readonly string[];
    } | null>
  > {
    if (!isUuid(id)) {
      return ok(null);
    }
    try {
      const result = await sql<ContestDbRow>`
        SELECT ${CONTEST_COLUMNS}
        FROM work.pending_contest c
        WHERE c.id = ${id}::uuid AND c.status = 'open'
        FOR UPDATE
      `.execute(txOf(tx));
      const row = result.rows[0];
      if (row === undefined) {
        return ok(null);
      }
      const mapped = rowFromDb(row);
      if (!mapped.ok) {
        return mapped;
      }
      const proposalIds = new Set<string>([
        mapped.value.challengerProposalId,
        ...mapped.value.observations.map((observation) => observation.proposalId),
      ]);
      return ok({
        id: mapped.value.id,
        unitId: mapped.value.unitId,
        challengerProposalIds: [...proposalIds].sort(),
      });
    } catch (error) {
      return errOf(error);
    }
  }

  async setResolution(tx: Tx, id: string, changesetId: string | null): Promise<Result<void>> {
    if (!isUuid(id) || (changesetId !== null && !isUuid(changesetId))) {
      return err(appError('validation_failed', 'the contest and changeset ids must be UUIDs'));
    }
    try {
      const updated = await sql<{ id: string }>`
        UPDATE work.pending_contest
        SET resolution_changeset_id = ${changesetId}::uuid
        WHERE id = ${id}::uuid
        RETURNING id
      `.execute(txOf(tx));
      return updated.rows.length === 0
        ? err(appError('not_found', 'the contest does not exist'))
        : ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  async resolvedBy(
    tx: Tx,
    changesetId: string,
  ): Promise<Result<readonly { readonly id: string; readonly unitId: string }[]>> {
    if (!isUuid(changesetId)) {
      return ok([]);
    }
    try {
      const result = await sql<{ id: string; unit_id: string }>`
        SELECT c.id, c.unit_id
        FROM work.pending_contest c
        WHERE c.status = 'open' AND c.resolution_changeset_id = ${changesetId}::uuid
        ORDER BY c.created_at, c.id
      `.execute(txOf(tx));
      return ok(result.rows.map((row) => ({ id: row.id, unitId: row.unit_id })));
    } catch (error) {
      return errOf(error);
    }
  }

  async markRechecked(tx: Tx, id: string, at: Iso8601): Promise<Result<void>> {
    if (!isUuid(id)) {
      return ok(undefined);
    }
    try {
      await sql`
        UPDATE work.pending_contest SET last_recheck_at = ${at}::timestamptz WHERE id = ${id}::uuid
      `.execute(txOf(tx));
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  async listStalePending(
    tx: Tx,
    olderThan: Iso8601,
    limit: number,
  ): Promise<Result<readonly { readonly id: string; readonly unitId: string }[]>> {
    try {
      const result = await sql<{ id: string; unit_id: string }>`
        SELECT c.id, c.unit_id
        FROM work.pending_contest c
        WHERE c.status = 'pending'
          AND coalesce(c.last_recheck_at, c.created_at) < ${olderThan}::timestamptz
        ORDER BY coalesce(c.last_recheck_at, c.created_at), c.id
        LIMIT ${clampLimit(limit)}
      `.execute(txOf(tx));
      return ok(result.rows.map((row) => ({ id: row.id, unitId: row.unit_id })));
    } catch (error) {
      return errOf(error);
    }
  }

  async listOwed(
    tx: Tx,
    limit: number,
  ): Promise<
    Result<
      readonly {
        readonly proposalId: string;
        readonly incumbentUnitId: string;
        readonly observation: ContestObservation;
      }[]
    >
  > {
    try {
      const result = await sql<{ id: string; contest: unknown }>`
        SELECT p.id, p.payload -> 'contest' AS contest
        FROM work.proposal p
        WHERE p.op = 'CONTEST'
          AND p.status = 'open'
          AND jsonb_typeof(p.payload #> '{contest,incumbentUnitId}') = 'string'
          AND jsonb_typeof(p.payload #> '{contest,originKey}') = 'string'
          AND jsonb_typeof(p.payload #> '{contest,observedDay}') = 'string'
          AND jsonb_typeof(p.payload #> '{contest,assertionHash}') = 'string'
          AND NOT EXISTS (
            SELECT 1
            FROM work.pending_contest c
            WHERE c.observations @> jsonb_build_array(jsonb_build_object('proposalId', p.id::text))
          )
        ORDER BY p.created_at, p.id
        LIMIT ${clampLimit(limit)}
      `.execute(txOf(tx));
      const owed: {
        proposalId: string;
        incumbentUnitId: string;
        observation: ContestObservation;
      }[] = [];
      for (const row of result.rows) {
        const contest = isRecord(row.contest) ? row.contest : {};
        const incumbentUnitId = contest['incumbentUnitId'];
        const originKey = contest['originKey'];
        const observedDay = contest['observedDay'];
        const assertionHash = contest['assertionHash'];
        if (
          typeof incumbentUnitId !== 'string' ||
          typeof originKey !== 'string' ||
          typeof observedDay !== 'string' ||
          typeof assertionHash !== 'string'
        ) {
          continue;
        }
        owed.push({
          proposalId: row.id,
          incumbentUnitId,
          observation: {
            originKey,
            observedDay,
            baseSha: typeof contest['baseSha'] === 'string' ? contest['baseSha'] : null,
            synthetic: contest['synthetic'] === true,
            proposalId: row.id,
            assertionHash,
          },
        });
      }
      return ok(owed);
    } catch (error) {
      return errOf(error);
    }
  }
}
