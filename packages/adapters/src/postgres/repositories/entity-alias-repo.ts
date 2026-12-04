// SPDX-License-Identifier: Apache-2.0
/**
 * PostgreSQL entity aliases on the review pool. An alias is identified by its normalised text and
 * names the entity (canonical key) it currently belongs to. A merge appends one ledger row that
 * snapshots the previous owner of every alias together with the evidence links that were attached
 * to them, then repoints the aliases; an unmerge appends a second ledger row and puts every alias
 * back exactly as snapshotted. The ledger has no update or delete path, and evidence rows are
 * never rewritten. The evidence of an alias is the live evidence of the newest revision of the
 * unit whose key is the alias's entity.
 */

import type { Tx } from '@ambrosio/app-kit';
import type {
  AliasCandidate,
  EntityAliasRepository,
  EvidenceLinkSnapshot,
  MergeLedgerRow,
} from '@ambrosio/app-knowledge';
import { appError, err, ok, type Iso8601, type Result } from '@ambrosio/kernel';
import { Type } from '@sinclair/typebox';
import { sql } from 'kysely';

import { txOf } from '../unit-of-work.js';
import { isUuid, requireWorkspace } from './knowledge-rows.js';
import { decodeStored, errOf, isoOf, jsonbOf } from './repository-support.js';

const SnapshotSchema = Type.Object({
  priorEntities: Type.Array(Type.Object({ aliasId: Type.String(), entityId: Type.String() })),
  evidence: Type.Array(
    Type.Object({ evidenceId: Type.String(), aliasId: Type.String(), entityId: Type.String() }),
  ),
});

type LedgerDbRow = {
  id: string;
  canonical_key: string;
  alias_norms: string[];
  merged_evidence_snapshot: unknown;
  recorded_at: Date | string;
  reversed_at: Date | string | null;
};

function ascendingTexts(values: readonly string[]): string[] {
  return [...new Set(values)].sort();
}

/** Newest-revision live evidence of the unit keyed by each alias's entity, in a stable order. */
function evidenceLinksQuery(aliasIds: readonly string[]) {
  const ids = [...aliasIds];
  return sql<{ evidence_id: string; alias_norm: string; canonical_key: string }>`
    SELECT e.id AS evidence_id, a.alias_norm, a.canonical_key
    FROM brain.entity_alias a
    JOIN brain.knowledge_unit u ON u.key = a.canonical_key
    JOIN LATERAL (
      SELECT r.id
      FROM brain.ku_revision r
      WHERE r.unit_id = u.id
      ORDER BY r.rev DESC
      LIMIT 1
    ) latest ON true
    JOIN brain.ku_evidence e ON e.revision_id = latest.id AND e.withdrawn_at IS NULL
    WHERE a.alias_norm = ANY (${ids}::text[])
    ORDER BY a.alias_norm, e.id
  `;
}

export class PgEntityAliasRepository implements EntityAliasRepository {
  async candidates(
    tx: Tx,
    workspaceId: string,
    limit: number,
  ): Promise<Result<readonly AliasCandidate[]>> {
    const workspace = requireWorkspace(workspaceId);
    if (!workspace.ok) {
      return workspace;
    }
    if (!Number.isInteger(limit) || limit < 1) {
      return err(appError('validation_failed', 'limit must be a positive whole number'));
    }
    try {
      const result = await sql<{
        alias_norm: string;
        canonical_key: string;
        evidence_count: number;
      }>`
        SELECT a.alias_norm, a.canonical_key, count(e.id)::int AS evidence_count
        FROM brain.entity_alias a
        LEFT JOIN brain.knowledge_unit u
          ON u.key = a.canonical_key AND u.workspace_id = ${workspaceId}::uuid
        LEFT JOIN LATERAL (
          SELECT r.id
          FROM brain.ku_revision r
          WHERE r.unit_id = u.id
          ORDER BY r.rev DESC
          LIMIT 1
        ) latest ON true
        LEFT JOIN brain.ku_evidence e ON e.revision_id = latest.id AND e.withdrawn_at IS NULL
        GROUP BY a.alias_norm, a.canonical_key, a.blocking_prefix
        ORDER BY a.blocking_prefix, a.alias_norm
        LIMIT ${limit}::int
      `.execute(txOf(tx));
      return ok(
        result.rows.map((row) => ({
          aliasId: row.alias_norm,
          entityId: row.canonical_key,
          alias: row.alias_norm,
          evidenceCount: row.evidence_count,
        })),
      );
    } catch (error) {
      return errOf(error);
    }
  }

  async evidenceLinks(
    tx: Tx,
    aliasIds: readonly string[],
  ): Promise<Result<readonly EvidenceLinkSnapshot[]>> {
    const ids = ascendingTexts(aliasIds);
    if (ids.length === 0) {
      return ok([]);
    }
    try {
      const result = await evidenceLinksQuery(ids).execute(txOf(tx));
      return ok(
        result.rows.map((row) => ({
          evidenceId: row.evidence_id,
          aliasId: row.alias_norm,
          entityId: row.canonical_key,
        })),
      );
    } catch (error) {
      return errOf(error);
    }
  }

  async applyMerge(
    tx: Tx,
    input: {
      canonicalEntityId: string;
      aliasIds: readonly string[];
      ledgerId: string;
      priorEntities: readonly { aliasId: string; entityId: string }[];
      evidenceSnapshot: readonly EvidenceLinkSnapshot[];
      at: Iso8601;
    },
  ): Promise<Result<void>> {
    const aliasIds = ascendingTexts(input.aliasIds);
    if (!isUuid(input.ledgerId) || aliasIds.length === 0 || input.canonicalEntityId.length === 0) {
      return err(appError('validation_failed', 'a merge needs a ledger id, an entity and aliases'));
    }
    const covered = new Set(input.priorEntities.map((prior) => prior.aliasId));
    if (!aliasIds.every((aliasId) => covered.has(aliasId))) {
      return err(
        appError('validation_failed', 'every merged alias needs its prior entity in the snapshot'),
      );
    }
    const snapshot = jsonbOf<unknown>({
      priorEntities: input.priorEntities,
      evidence: input.evidenceSnapshot,
    });
    if (!snapshot.ok) {
      return snapshot;
    }
    try {
      const db = txOf(tx);
      const existing = await sql<{ alias_norm: string }>`
        SELECT alias_norm FROM brain.entity_alias WHERE alias_norm = ANY (${aliasIds}::text[])
      `.execute(db);
      if (existing.rows.length !== aliasIds.length) {
        return err(appError('not_found', 'a merged alias does not exist'));
      }
      await sql`
        INSERT INTO brain.entity_merge_ledger (
          id, action, canonical_key, alias_norms, merged_evidence_snapshot, reason, recorded_at
        ) VALUES (
          ${input.ledgerId}::uuid, 'merged', ${input.canonicalEntityId}, ${aliasIds}::text[],
          ${snapshot.value}, 'accepted entity merge', ${input.at}::timestamptz
        )
      `.execute(db);
      await sql`
        UPDATE brain.entity_alias
        SET canonical_key = ${input.canonicalEntityId}, merge_ledger_id = ${input.ledgerId}::uuid
        WHERE alias_norm = ANY (${aliasIds}::text[])
      `.execute(db);
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  async ledger(tx: Tx, ledgerId: string): Promise<Result<MergeLedgerRow | null>> {
    if (!isUuid(ledgerId)) {
      return ok(null);
    }
    try {
      const result = await sql<LedgerDbRow>`
        SELECT m.id, m.canonical_key, m.alias_norms, m.merged_evidence_snapshot, m.recorded_at,
               (SELECT u.recorded_at FROM brain.entity_merge_ledger u
                WHERE u.reverses_ledger_id = m.id) AS reversed_at
        FROM brain.entity_merge_ledger m
        WHERE m.id = ${ledgerId}::uuid AND m.action = 'merged'
      `.execute(txOf(tx));
      const row = result.rows[0];
      if (row === undefined) {
        return ok(null);
      }
      const snapshot = decodeStored(SnapshotSchema, row.merged_evidence_snapshot, 'merge snapshot');
      if (!snapshot.ok) {
        return snapshot;
      }
      return ok({
        id: row.id,
        canonicalEntityId: row.canonical_key,
        aliasIds: row.alias_norms,
        priorEntities: snapshot.value.priorEntities,
        evidenceSnapshot: snapshot.value.evidence,
        mergedAt: isoOf(row.recorded_at),
        reversedAt: row.reversed_at === null ? null : isoOf(row.reversed_at),
      });
    } catch (error) {
      return errOf(error);
    }
  }

  async restore(tx: Tx, row: MergeLedgerRow, at: Iso8601): Promise<Result<void>> {
    if (!isUuid(row.id)) {
      return err(appError('validation_failed', 'the ledger id must be a UUID'));
    }
    const snapshot = jsonbOf<unknown>({
      priorEntities: row.priorEntities,
      evidence: row.evidenceSnapshot,
    });
    if (!snapshot.ok) {
      return snapshot;
    }
    const aliasIds = row.priorEntities.map((prior) => prior.aliasId);
    const entityIds = row.priorEntities.map((prior) => prior.entityId);
    try {
      const db = txOf(tx);
      await sql`
        SELECT pg_advisory_xact_lock(hashtextextended(${`entity_merge:${row.id}`}, 0))
      `.execute(db);
      const state = await sql<{ reversed: boolean; intact: number }>`
        SELECT
          EXISTS (
            SELECT 1 FROM brain.entity_merge_ledger WHERE reverses_ledger_id = ${row.id}::uuid
          ) AS reversed,
          (SELECT count(*)::int FROM brain.entity_alias
           WHERE alias_norm = ANY (${aliasIds}::text[]) AND merge_ledger_id = ${row.id}::uuid
          ) AS intact
      `.execute(db);
      const found = state.rows[0];
      if (found?.reversed === true) {
        return err(
          appError('conflict', 'the merge was already reversed', { reason: 'merge_reversed' }),
        );
      }
      if (found?.intact !== aliasIds.length) {
        return err(
          appError('conflict', 'an alias changed after the merge', { reason: 'alias_changed' }),
        );
      }
      const appended = await sql<{ id: string }>`
        INSERT INTO brain.entity_merge_ledger (
          action, canonical_key, alias_norms, merged_evidence_snapshot, reason,
          reverses_ledger_id, recorded_at
        ) VALUES (
          'unmerged', ${row.canonicalEntityId}, ${ascendingTexts(row.aliasIds)}::text[],
          ${snapshot.value}, 'entity merge reversed', ${row.id}::uuid, ${at}::timestamptz
        )
        RETURNING id
      `.execute(db);
      const unmergeId = appended.rows[0]?.id;
      if (unmergeId === undefined) {
        return err(appError('unavailable', 'the unmerge ledger row could not be read back'));
      }
      await sql`
        UPDATE brain.entity_alias a
        SET canonical_key = prior.entity_id, merge_ledger_id = ${unmergeId}::uuid
        FROM unnest(${aliasIds}::text[], ${entityIds}::text[]) AS prior(alias_id, entity_id)
        WHERE a.alias_norm = prior.alias_id
      `.execute(db);
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }
}
