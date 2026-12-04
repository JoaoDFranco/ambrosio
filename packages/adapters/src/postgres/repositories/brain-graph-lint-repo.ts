// SPDX-License-Identifier: Apache-2.0
/**
 * Read-only structural checks over the visible knowledge graph, run on the read pool. Every check
 * works on the published view at the current watermark, so a staged changeset never shows up as an
 * anomaly. The statements only select.
 */

import type { Tx } from '@ambrosio/app-kit';
import type {
  BrainGraphLintRepository,
  GraphLintFinding,
  GraphLintKind,
} from '@ambrosio/app-knowledge';
import { appError, err, ok, type Result } from '@ambrosio/kernel';
import { sql } from 'kysely';

import { txOf } from '../unit-of-work.js';
import { isUuid } from './knowledge-rows.js';
import { errOf } from './repository-support.js';

type FindingRow = { kind: string; unit_id: string; detail: string };

const GRAPH_LINT_KINDS = [
  'relation_to_deprecated_without_successor',
  'orphan_accepted_unit',
  'evidence_only_withdrawn',
  'evidence_only_synthetic',
  'missing_v2_field',
  'duplicate_key',
] as const satisfies readonly GraphLintKind[];

function isLintKind(value: string): value is GraphLintKind {
  return (GRAPH_LINT_KINDS as readonly string[]).includes(value);
}

export class PgBrainGraphLintRepository implements BrainGraphLintRepository {
  /** Findings for one workspace, ordered by check and unit id. */
  async lint(tx: Tx, workspaceId: string): Promise<Result<readonly GraphLintFinding[]>> {
    if (!isUuid(workspaceId)) {
      return err(appError('validation_failed', 'the workspace id must be a UUID'));
    }
    try {
      const result = await sql<FindingRow>`
        WITH wm AS (SELECT brain.current_watermark() AS value),
        accepted AS (
          SELECT v.unit_id, v.key, v.revision_id, v.workspace_id
          FROM wm, brain.visible_units(wm.value) v
          WHERE v.workspace_id = ${workspaceId}::uuid AND v.unit_status = 'accepted'
        ),
        deprecated AS (
          SELECT v.unit_id, v.key
          FROM wm, brain.visible_units(wm.value) v
          WHERE v.workspace_id = ${workspaceId}::uuid
            AND v.unit_status = 'deprecated' AND v.superseded_by IS NULL
        ),
        relations AS (
          SELECT r.from_unit, r.to_unit, r.relation
          FROM wm, brain.visible_relations(wm.value) r
          WHERE r.status = 'accepted'
        ),
        revisions AS (
          SELECT r.id, r.origin, r.statement, r.schema_id, r.body
          FROM wm, brain.visible_revisions(wm.value) r
        ),
        live_evidence AS (
          SELECT e.revision_id, s.authority_class
          FROM wm, brain.visible_evidence(wm.value) e
          LEFT JOIN work.source s ON s.id = e.source_id
          WHERE e.withdrawn_at IS NULL
        )
        SELECT 'relation_to_deprecated_without_successor' AS kind, a.unit_id,
               'a ' || rel.relation || ' relation points at the deprecated unit ' || d.key
                 || ', which has no successor' AS detail
        FROM accepted a
        JOIN relations rel ON rel.from_unit = a.unit_id
        JOIN deprecated d ON d.unit_id = rel.to_unit
        UNION ALL
        SELECT 'orphan_accepted_unit', a.unit_id,
               'the unit ' || a.key || ' has no accepted relation to another unit'
        FROM accepted a
        WHERE NOT EXISTS (
          SELECT 1 FROM relations rel WHERE rel.from_unit = a.unit_id OR rel.to_unit = a.unit_id
        )
        UNION ALL
        SELECT 'evidence_only_withdrawn', a.unit_id,
               'the machine-authored current revision of ' || a.key || ' has no live evidence'
        FROM accepted a
        JOIN revisions rev ON rev.id = a.revision_id
        WHERE rev.origin <> 'human'
          AND NOT EXISTS (SELECT 1 FROM live_evidence le WHERE le.revision_id = a.revision_id)
        UNION ALL
        SELECT 'evidence_only_synthetic', a.unit_id,
               'every live evidence record of ' || a.key || ' comes from a synthetic source'
        FROM accepted a
        WHERE EXISTS (SELECT 1 FROM live_evidence le WHERE le.revision_id = a.revision_id)
          AND NOT EXISTS (
            SELECT 1 FROM live_evidence le
            WHERE le.revision_id = a.revision_id
              AND le.authority_class IS DISTINCT FROM 'synthetic'
          )
        UNION ALL
        SELECT 'missing_v2_field', a.unit_id,
               'the unit ' || a.key || ' lacks a statement, schema id, body object or scope keys'
        FROM accepted a
        JOIN revisions rev ON rev.id = a.revision_id
        JOIN brain.knowledge_unit u ON u.id = a.unit_id
        WHERE btrim(rev.statement) = ''
          OR btrim(rev.schema_id) = ''
          OR jsonb_typeof(rev.body) IS DISTINCT FROM 'object'
          OR jsonb_typeof(u.scope) IS DISTINCT FROM 'object'
          OR NOT (u.scope ?& ARRAY['domains', 'concepts', 'repos'])
        UNION ALL
        SELECT 'duplicate_key', u.id,
               'the key ' || u.key || ' repeats another key when case is ignored'
        FROM brain.knowledge_unit u
        WHERE u.workspace_id = ${workspaceId}::uuid
          AND EXISTS (
            SELECT 1
            FROM brain.knowledge_unit other
            WHERE other.workspace_id = u.workspace_id
              AND lower(other.key) = lower(u.key)
              AND other.id <> u.id
          )
        ORDER BY 1, 2
      `.execute(txOf(tx));
      const findings: GraphLintFinding[] = [];
      for (const row of result.rows) {
        if (!isLintKind(row.kind)) {
          return err(appError('invariant_violated', 'the lint query produced an unknown check'));
        }
        findings.push({ kind: row.kind, unitId: row.unit_id, detail: row.detail });
      }
      return ok(findings);
    } catch (error) {
      return errOf(error);
    }
  }
}
