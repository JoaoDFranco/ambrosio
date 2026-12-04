// SPDX-License-Identifier: Apache-2.0
/**
 * PostgreSQL repositories of source events, the evidence they withdraw and the privacy purge. Every
 * step of an event (append, withdraw, tighten, mark stale, queue for Dream) runs on one review-pool
 * transaction, so a reader on another pool sees the old classification until the commit and the new
 * one after it, never a looser value in between. Only the final delete of a purge runs on the
 * privacy pool, in its own transaction after the review transaction committed; the evidence rows of
 * a deleted source stay behind as tombstones with no source id.
 */

import type { Tx } from '@ambrosio/app-kit';
import type {
  EvidenceRepository,
  PrivacyPurgePort,
  SourceEventRepository,
  SupportEvidenceRow,
} from '@ambrosio/app-knowledge';
import type { Classification } from '@ambrosio/domain-knowledge';
import { appError, clampLimit, err, ok, type Iso8601, type Result } from '@ambrosio/kernel';
import { AuthorityClassSchema, type SourceEventKind } from '@ambrosio/schemas';
import { Value } from '@sinclair/typebox/value';
import { sql } from 'kysely';

import { txOf } from '../unit-of-work.js';
import { CLASSIFICATION_ORDER, isUuid } from './knowledge-rows.js';
import { errOf } from './repository-support.js';

function classificationOf(value: string): Classification | null {
  return CLASSIFICATION_ORDER.find((candidate) => candidate === value) ?? null;
}

/** Source events on the review pool, which holds `INSERT` on the event table. */
export class PgSourceEventRepository implements SourceEventRepository {
  async append(
    tx: Tx,
    event: {
      readonly sourceId: string;
      readonly sourceKey: string;
      readonly kind: SourceEventKind;
      readonly actor: string;
      readonly newClassification: Classification | null;
      readonly reason: string;
      readonly at: Iso8601;
    },
  ): Promise<Result<{ eventId: string }>> {
    if (!isUuid(event.sourceId)) {
      return err(appError('validation_failed', 'the event source id must be a UUID'));
    }
    try {
      const result = await sql<{ id: string }>`
        INSERT INTO work.source_event (
          source_id, source_key, kind, actor, new_classification, reason, recorded_at
        ) VALUES (
          ${event.sourceId}::uuid, ${event.sourceKey}, ${event.kind}, ${event.actor},
          ${event.newClassification}, ${event.reason}, ${event.at}::timestamptz
        )
        RETURNING id
      `.execute(txOf(tx));
      const row = result.rows[0];
      return row === undefined
        ? err(appError('unavailable', 'the event insert returned no row'))
        : ok({ eventId: row.id });
    } catch (error) {
      return errOf(error);
    }
  }

  /**
   * The newest reclassification or access narrowing wins; when two share a timestamp the more
   * restrictive one does, as in the database's own recomputation.
   */
  async currentClassification(tx: Tx, sourceId: string): Promise<Result<Classification | null>> {
    if (!isUuid(sourceId)) {
      return ok(null);
    }
    try {
      const result = await sql<{ classification: string }>`
        SELECT coalesce(
          (
            SELECT ev.new_classification
            FROM work.source_event ev
            WHERE ev.source_id = s.id AND ev.kind IN ('reclassified', 'access_narrowed')
            ORDER BY
              ev.recorded_at DESC,
              array_position(
                ARRAY['public', 'internal', 'confidential', 'restricted'], ev.new_classification
              ) DESC
            LIMIT 1
          ),
          s.classification
        ) AS classification
        FROM work.source s
        WHERE s.id = ${sourceId}::uuid
      `.execute(txOf(tx));
      const row = result.rows[0];
      if (row === undefined) {
        return ok(null);
      }
      const known = classificationOf(row.classification);
      return known === null
        ? err(appError('schema_mismatch', 'stored source classification is unknown'))
        : ok(known);
    } catch (error) {
      return errOf(error);
    }
  }

  async hasPurgedFor(tx: Tx, sourceId: string): Promise<Result<boolean>> {
    if (!isUuid(sourceId)) {
      return ok(false);
    }
    try {
      const result = await sql<{ found: boolean }>`
        SELECT EXISTS (
          SELECT 1 FROM work.source_event ev
          WHERE ev.source_id = ${sourceId}::uuid AND ev.kind = 'purged'
        ) AS found
      `.execute(txOf(tx));
      return ok(result.rows[0]?.found === true);
    } catch (error) {
      return errOf(error);
    }
  }

  async hasKind(tx: Tx, sourceKey: string, kind: SourceEventKind): Promise<Result<boolean>> {
    try {
      const result = await sql<{ found: boolean }>`
        SELECT EXISTS (
          SELECT 1 FROM work.source_event ev
          WHERE ev.source_key = ${sourceKey} AND ev.kind = ${kind}
        ) AS found
      `.execute(txOf(tx));
      return ok(result.rows[0]?.found === true);
    } catch (error) {
      return errOf(error);
    }
  }
}

const SUPPORT_RELATIONS = ['depends_on', 'refines', 'part_of'] as const;

function ascendingUuids(ids: readonly string[]): string[] {
  return [...new Set(ids)].filter(isUuid).sort();
}

/** Evidence reads and withdrawals on the review pool, which reads revisions and evidence directly. */
export class PgEvidenceRepository implements EvidenceRepository {
  async dependentsOf(tx: Tx, sourceId: string): Promise<Result<readonly string[]>> {
    if (!isUuid(sourceId)) {
      return ok([]);
    }
    try {
      const result = await sql<{ unit_id: string }>`
        SELECT DISTINCT r.unit_id
        FROM brain.ku_evidence e
        JOIN brain.ku_revision r ON r.id = e.revision_id
        JOIN brain.knowledge_unit u ON u.id = r.unit_id
        JOIN work.source s ON s.id = e.source_id AND s.workspace_id = u.workspace_id
        WHERE e.source_id = ${sourceId}::uuid AND e.withdrawn_at IS NULL
        ORDER BY r.unit_id
      `.execute(txOf(tx));
      return ok(result.rows.map((row) => row.unit_id));
    } catch (error) {
      return errOf(error);
    }
  }

  async hasLiveEvidence(tx: Tx, sourceId: string): Promise<Result<boolean>> {
    if (!isUuid(sourceId)) {
      return ok(false);
    }
    try {
      const result = await sql<{ found: boolean }>`
        SELECT EXISTS (
          SELECT 1 FROM brain.ku_evidence e
          WHERE e.source_id = ${sourceId}::uuid AND e.withdrawn_at IS NULL
        ) AS found
      `.execute(txOf(tx));
      return ok(result.rows[0]?.found === true);
    } catch (error) {
      return errOf(error);
    }
  }

  async relationDependentsOf(
    tx: Tx,
    unitIds: readonly string[],
  ): Promise<Result<readonly string[]>> {
    const ids = ascendingUuids(unitIds);
    if (ids.length === 0) {
      return ok([]);
    }
    try {
      const result = await sql<{ from_unit: string }>`
        SELECT DISTINCT rel.from_unit
        FROM brain.ku_relation rel
        WHERE rel.to_unit = ANY (${ids}::uuid[])
          AND rel.relation = ANY (${[...SUPPORT_RELATIONS]}::text[])
          AND rel.status = 'accepted'
        ORDER BY rel.from_unit
      `.execute(txOf(tx));
      return ok(result.rows.map((row) => row.from_unit));
    } catch (error) {
      return errOf(error);
    }
  }

  async lockSourcesExclusive(tx: Tx, sourceIds: readonly string[]): Promise<Result<void>> {
    const ids = ascendingUuids(sourceIds);
    try {
      const db = txOf(tx);
      for (const id of ids) {
        await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`source:${id}`}, 0))`.execute(db);
      }
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  async withdrawForSource(
    tx: Tx,
    sourceId: string,
    at: Iso8601,
  ): Promise<Result<readonly string[]>> {
    if (!isUuid(sourceId)) {
      return ok([]);
    }
    try {
      const result = await sql<{ unit_id: string }>`
        WITH withdrawn AS (
          UPDATE brain.ku_evidence
          SET withdrawn_at = ${at}::timestamptz
          WHERE source_id = ${sourceId}::uuid AND withdrawn_at IS NULL
          RETURNING revision_id
        )
        SELECT DISTINCT r.unit_id
        FROM withdrawn w
        JOIN brain.ku_revision r ON r.id = w.revision_id
        ORDER BY r.unit_id
      `.execute(txOf(tx));
      return ok(result.rows.map((row) => row.unit_id));
    } catch (error) {
      return errOf(error);
    }
  }

  /**
   * Every evidence row of the unit's latest published revision, withdrawn rows included and
   * flagged, with the unit's flavour so the caller can derive the authority weight.
   */
  async supportInputs(tx: Tx, unitId: string): Promise<Result<readonly SupportEvidenceRow[]>> {
    if (!isUuid(unitId)) {
      return ok([]);
    }
    try {
      const result = await sql<{
        stance: SupportEvidenceRow['stance'];
        withdrawn_at: Date | string | null;
        source_key: string;
        origin_key: string | null;
        authority_class: string | null;
        flavour: string;
      }>`
        SELECT e.stance, e.withdrawn_at, e.source_key, s.origin_key, s.authority_class, u.flavour
        FROM brain.knowledge_unit u
        CROSS JOIN LATERAL (
          SELECT r.id
          FROM brain.visible_revisions_of(brain.current_watermark(), ARRAY[u.id]) r
          ORDER BY r.rev DESC
          LIMIT 1
        ) latest
        JOIN brain.ku_evidence e ON e.revision_id = latest.id
        LEFT JOIN work.source s ON s.id = e.source_id
        WHERE u.id = ${unitId}::uuid AND e.withdrawn_at IS NULL
        ORDER BY e.id
      `.execute(txOf(tx));
      const inputs: SupportEvidenceRow[] = [];
      for (const row of result.rows) {
        const authorityClass =
          row.authority_class !== null && Value.Check(AuthorityClassSchema, row.authority_class)
            ? row.authority_class
            : 'document';
        inputs.push({
          originKey: row.origin_key ?? `purged:${row.source_key}`,
          authorityClass,
          flavour: row.flavour,
          stance: row.stance,
          withdrawn: row.withdrawn_at !== null,
        });
      }
      return ok(inputs);
    } catch (error) {
      return errOf(error);
    }
  }
}

/**
 * The two reads and writes of a purge. `listPending` runs read-only on the review pool;
 * `deleteSource` runs on the privacy pool, whose only rights are to read and delete sources.
 */
export class PgPrivacyPurgePort implements PrivacyPurgePort {
  async deleteSource(tx: Tx, sourceId: string): Promise<Result<void>> {
    if (!isUuid(sourceId)) {
      return ok(undefined);
    }
    try {
      await sql`DELETE FROM work.source WHERE id = ${sourceId}::uuid`.execute(txOf(tx));
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  async listPending(
    tx: Tx,
    limit: number,
  ): Promise<Result<readonly { readonly sourceId: string; readonly snapshotSha256: string }[]>> {
    try {
      const result = await sql<{ source_id: string; source_key: string }>`
        SELECT ev.source_id, ev.source_key
        FROM work.source_event ev
        JOIN work.source s ON s.id = ev.source_id
        WHERE ev.kind = 'purged' AND ev.source_id IS NOT NULL
        ORDER BY ev.recorded_at, ev.id
        LIMIT ${clampLimit(limit)}
      `.execute(txOf(tx));
      return ok(
        result.rows.map((row) => ({ sourceId: row.source_id, snapshotSha256: row.source_key })),
      );
    } catch (error) {
      return errOf(error);
    }
  }
}
