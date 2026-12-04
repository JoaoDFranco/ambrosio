// SPDX-License-Identifier: Apache-2.0
/**
 * PostgreSQL causal decision graph. Edges are written on the review pool under a per-workspace
 * advisory lock, and a reachability walk refuses any edge that would close a cycle; the table has
 * no trigger for this, so every writer must go through this repository. Traversals run on any
 * pool that holds the visibility functions and apply the workspace, classification ceiling,
 * accepted-status and published-watermark filters at every hop, so a restricted unit in the
 * middle of a chain hides the chain beyond it.
 */

import type { Tx } from '@ambrosio/app-kit';
import type {
  ChainQuery,
  DecisionChainResult,
  DecisionGraphRepository,
  EmbedBatcher,
  RankedId,
  ReadScope,
  RetractionGraph,
} from '@ambrosio/app-knowledge';
import type { Classification, SupportOrigin } from '@ambrosio/domain-knowledge';
import { appError, err, ok, type Iso8601, type Result } from '@ambrosio/kernel';
import type { DecisionEdge, DecisionTraceNode } from '@ambrosio/schemas';
import { sql } from 'kysely';

import { txOf } from '../unit-of-work.js';
import { classificationsUpTo, isUuid, servedCeilingOf } from './knowledge-rows.js';
import {
  MAX_SEARCH_FETCH,
  searchEmbeddings,
  searchStatements,
  vectorLiteral,
} from './knowledge-search.js';
import { errOf, isoOf } from './repository-support.js';

const MAX_HOPS = 10;
const DEPENDANT_RELATIONS = ['depends_on', 'refines', 'part_of'] as const;
const DECISION_FLAVOURS = ['decision', 'decision-record'] as const;

export type DecisionGraphOptions = {
  /** Scopes key lookups and precedent search to one workspace; without it the key must be unique. */
  readonly workspaceId?: string;
  /** Embeds the scenario for the vector channel of the precedent search. */
  readonly embedder?: EmbedBatcher;
};

type EdgeRow = {
  id: string;
  workspace_id: string;
  from_unit_id: string;
  to_unit_id: string;
  causal_kind: DecisionEdge['causalKind'];
  rationale: string;
  evidence_id: string;
  created_at: Date | string;
};

function edgeOf(row: EdgeRow): DecisionEdge {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    fromUnitId: row.from_unit_id,
    toUnitId: row.to_unit_id,
    causalKind: row.causal_kind,
    rationale: row.rationale,
    evidenceId: row.evidence_id,
    createdAt: isoOf(row.created_at),
  };
}

function ascendingUuids(ids: readonly string[]): string[] {
  return [...new Set(ids)].filter(isUuid).sort();
}

async function lockWorkspaces(
  db: ReturnType<typeof txOf>,
  workspaceIds: readonly string[],
): Promise<void> {
  for (const workspaceId of [...new Set(workspaceIds)].sort()) {
    await sql`
      SELECT pg_advisory_xact_lock(hashtext(${`decision_edge:${workspaceId}`}))
    `.execute(db);
  }
}

/**
 * Kysely implementation of {@link DecisionGraphRepository}. Writes expect the review pool; the
 * traversal and precedent reads take whichever pool the caller's transaction belongs to.
 */
export class PgDecisionGraphRepository implements DecisionGraphRepository {
  private readonly options: DecisionGraphOptions;

  constructor(options: DecisionGraphOptions = {}) {
    this.options = options;
  }

  async edgesTouching(
    tx: Tx,
    unitIds: readonly string[],
  ): Promise<Result<readonly DecisionEdge[]>> {
    const ids = ascendingUuids(unitIds);
    if (ids.length === 0) {
      return ok([]);
    }
    try {
      const result = await sql<EdgeRow>`
        WITH RECURSIVE reach(id) AS (
          SELECT e.id
          FROM brain.decision_edge e
          WHERE e.from_unit_id = ANY (${ids}::uuid[]) OR e.to_unit_id = ANY (${ids}::uuid[])
          UNION
          SELECT n.id
          FROM reach r
          JOIN brain.decision_edge c ON c.id = r.id
          JOIN brain.decision_edge n
            ON n.from_unit_id IN (c.from_unit_id, c.to_unit_id)
            OR n.to_unit_id IN (c.from_unit_id, c.to_unit_id)
        )
        SELECT e.id, u.workspace_id, e.from_unit_id, e.to_unit_id, e.causal_kind, e.rationale,
               e.evidence_id, e.created_at
        FROM reach r
        JOIN brain.decision_edge e ON e.id = r.id
        JOIN brain.knowledge_unit u ON u.id = e.from_unit_id
        ORDER BY e.created_at, e.id
      `.execute(txOf(tx));
      return ok(result.rows.map(edgeOf));
    } catch (error) {
      return errOf(error);
    }
  }

  /**
   * Takes the workspace edge lock before the row locks, so two transactions that add edges to the
   * same workspace never read the graph at the same time.
   */
  async lockUnits(tx: Tx, unitIds: readonly string[]): Promise<Result<void>> {
    const ids = ascendingUuids(unitIds);
    if (ids.length === 0) {
      return ok(undefined);
    }
    try {
      const db = txOf(tx);
      const owners = await sql<{ workspace_id: string }>`
        SELECT DISTINCT workspace_id FROM brain.knowledge_unit WHERE id = ANY (${ids}::uuid[])
      `.execute(db);
      await lockWorkspaces(
        db,
        owners.rows.map((row) => row.workspace_id),
      );
      await sql`
        SELECT id FROM brain.knowledge_unit
        WHERE id = ANY (${ids}::uuid[])
        ORDER BY id
        FOR UPDATE
      `.execute(db);
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  async insertEdge(tx: Tx, edge: DecisionEdge): Promise<Result<void>> {
    if (
      !isUuid(edge.id) ||
      !isUuid(edge.workspaceId) ||
      !isUuid(edge.fromUnitId) ||
      !isUuid(edge.toUnitId) ||
      !isUuid(edge.evidenceId)
    ) {
      return err(appError('validation_failed', 'decision edge ids must be UUIDs'));
    }
    if (edge.fromUnitId === edge.toUnitId) {
      return err(appError('validation_failed', 'a decision cannot cause itself'));
    }
    if (edge.rationale.trim().length === 0) {
      return err(appError('validation_failed', 'a decision edge needs a rationale'));
    }
    try {
      const db = txOf(tx);
      await lockWorkspaces(db, [edge.workspaceId]);
      const owned = await sql<{ id: string }>`
        SELECT id FROM brain.knowledge_unit
        WHERE id = ANY (${[edge.fromUnitId, edge.toUnitId]}::uuid[])
          AND workspace_id = ${edge.workspaceId}::uuid
      `.execute(db);
      if (owned.rows.length !== 2) {
        return err(appError('not_found', 'both decision units must exist in the workspace'));
      }
      const cycle = await sql<{ found: boolean }>`
        WITH RECURSIVE walk(unit_id, path) AS (
          SELECT ${edge.toUnitId}::uuid, ARRAY[${edge.toUnitId}::uuid]
          UNION ALL
          SELECT e.to_unit_id, w.path || e.to_unit_id
          FROM walk w
          JOIN brain.decision_edge e ON e.from_unit_id = w.unit_id
          WHERE e.to_unit_id <> ALL (w.path)
        )
        SELECT EXISTS (SELECT 1 FROM walk WHERE unit_id = ${edge.fromUnitId}::uuid) AS found
      `.execute(db);
      if (cycle.rows[0]?.found === true) {
        return err(
          appError('conflict', 'the edge would close a causal cycle', {
            reason: 'causal_cycle_detected',
          }),
        );
      }
      await sql`
        INSERT INTO brain.decision_edge (
          id, from_unit_id, to_unit_id, causal_kind, rationale, evidence_id, created_at
        ) VALUES (
          ${edge.id}::uuid, ${edge.fromUnitId}::uuid, ${edge.toUnitId}::uuid, ${edge.causalKind},
          ${edge.rationale}, ${edge.evidenceId}::uuid, ${edge.createdAt}::timestamptz
        )
        ON CONFLICT (from_unit_id, to_unit_id, causal_kind) DO NOTHING
      `.execute(db);
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  trace(conn: ReadScope, input: ChainQuery): Promise<Result<DecisionChainResult>> {
    return this.chain(conn, input, 'upstream');
  }

  impact(conn: ReadScope, input: ChainQuery): Promise<Result<DecisionChainResult>> {
    return this.chain(conn, input, 'downstream');
  }

  private async chain(
    conn: ReadScope,
    input: ChainQuery,
    direction: 'upstream' | 'downstream',
  ): Promise<Result<DecisionChainResult>> {
    if (input.unitKey.trim().length === 0) {
      return err(appError('validation_failed', 'a trace needs a unit key'));
    }
    if (!Number.isInteger(input.maxHops) || input.maxHops < 1 || input.maxHops > MAX_HOPS) {
      return err(appError('validation_failed', `maxHops must be between 1 and ${MAX_HOPS}`));
    }
    if (input.watermark !== null && !/^[0-9]+$/.test(input.watermark)) {
      return err(appError('validation_failed', 'the watermark must be a whole number'));
    }
    const classifications = [...classificationsUpTo(servedCeilingOf(input.ceiling))];
    const near = direction === 'upstream' ? sql.raw('to_unit_id') : sql.raw('from_unit_id');
    const far = direction === 'upstream' ? sql.raw('from_unit_id') : sql.raw('to_unit_id');
    const pinned =
      input.watermark === null ? sql`brain.current_watermark()` : sql`${input.watermark}::bigint`;
    try {
      const db = txOf(conn);
      const roots = await sql<{ id: string; workspace_id: string }>`
        SELECT u.id, u.workspace_id
        FROM brain.knowledge_unit u
        WHERE u.key = ${input.unitKey}
          AND (${this.options.workspaceId ?? null}::uuid IS NULL
               OR u.workspace_id = ${this.options.workspaceId ?? null}::uuid)
          AND u.effective_classification = ANY (${classifications}::text[])
          AND EXISTS (
            SELECT 1 FROM brain.visible_units_of(${pinned}, ARRAY[u.id]) v
            WHERE v.unit_status = 'accepted'
          )
      `.execute(db);
      const root = roots.rows[0];
      if (root === undefined) {
        return err(appError('not_found', 'the decision unit does not exist'));
      }
      if (roots.rows.length > 1) {
        return err(appError('conflict', 'the unit key exists in more than one workspace'));
      }
      const walked = await sql<{
        key: string;
        depth: number;
        path: string[];
        causal_kind: DecisionTraceNode['causalKind'];
      }>`
        WITH RECURSIVE walk(unit_id, key, depth, path, unit_path, causal_kind) AS (
          SELECT u.id, u.key, 0, ARRAY[u.key], ARRAY[u.id], NULL::text
          FROM brain.knowledge_unit u
          WHERE u.id = ${root.id}::uuid
          UNION ALL
          SELECT n.id, n.key, w.depth + 1, w.path || n.key, w.unit_path || n.id, e.causal_kind
          FROM walk w
          JOIN brain.decision_edge e ON e.${near} = w.unit_id
          JOIN brain.knowledge_unit n ON n.id = e.${far}
          WHERE w.depth < ${input.maxHops}::int
            AND n.id <> ALL (w.unit_path)
            AND n.workspace_id = ${root.workspace_id}::uuid
            AND n.effective_classification = ANY (${classifications}::text[])
            AND EXISTS (
              SELECT 1 FROM brain.visible_units_of(${pinned}, ARRAY[n.id]) v
              WHERE v.unit_status = 'accepted'
            )
        )
        SELECT key, depth, path, causal_kind
        FROM (
          SELECT DISTINCT ON (key) key, depth, path, causal_kind
          FROM walk
          WHERE depth > 0
          ORDER BY key, depth, path
        ) nearest
        ORDER BY depth, key
      `.execute(db);
      return ok({
        unitKey: input.unitKey,
        direction,
        nodes: walked.rows.map((row) => ({
          unitKey: row.key,
          depth: row.depth,
          path: row.path,
          causalKind: row.causal_kind,
        })),
      });
    } catch (error) {
      return errOf(error);
    }
  }

  async precedentCandidates(
    conn: ReadScope,
    input: { scenario: string; ceiling: Classification; limit: number },
  ): Promise<Result<{ lexical: readonly RankedId[]; vector: readonly RankedId[] }>> {
    if (input.scenario.trim().length === 0) {
      return err(appError('validation_failed', 'a scenario must not be empty'));
    }
    if (!Number.isInteger(input.limit) || input.limit < 1) {
      return err(appError('validation_failed', 'limit must be a positive whole number'));
    }
    const ceiling = servedCeilingOf(input.ceiling);
    const classifications = [...classificationsUpTo(ceiling)];
    const fetchLimit = Math.min(input.limit * 4, MAX_SEARCH_FETCH);
    const workspaceId = this.options.workspaceId ?? null;
    try {
      const db = txOf(conn);
      const clock = await sql<{ now: Date | string; watermark: string }>`
        SELECT now() AS now, brain.current_watermark()::text AS watermark
      `.execute(db);
      const stamp = clock.rows[0];
      if (stamp === undefined) {
        return err(appError('unavailable', 'the database clock could not be read'));
      }
      const watermark = Number(stamp.watermark);
      const asOf = isoOf(stamp.now);

      const keepDecisions = async (ranked: readonly string[]): Promise<readonly string[]> => {
        if (ranked.length === 0) {
          return [];
        }
        const ids = [...ranked];
        const kept = await sql<{ id: string }>`
          SELECT u.id
          FROM brain.knowledge_unit u
          WHERE u.id = ANY (${ids}::uuid[])
            AND (${workspaceId}::uuid IS NULL OR u.workspace_id = ${workspaceId}::uuid)
            AND u.effective_classification = ANY (${classifications}::text[])
            AND (u.flavour = ANY (${[...DECISION_FLAVOURS]}::text[])
                 OR u.flavour = 'position' OR u.org_role = 'position')
        `.execute(db);
        const allowed = new Set(kept.rows.map((row) => row.id));
        return ranked.filter((id) => allowed.has(id));
      };

      const statements = await searchStatements(db, {
        watermark,
        asOf,
        query: input.scenario,
        ceiling,
        limit: fetchLimit,
      });
      const lexical = (await keepDecisions(statements.map((match) => match.unitId))).slice(
        0,
        input.limit,
      );

      let vector: readonly string[] = [];
      if (this.options.embedder !== undefined) {
        const registry = await sql<{
          model_profile: string;
          embedding_model_version: string | null;
        }>`
          SELECT model_profile, embedding_model_version
          FROM brain.embedding_index_registry
          WHERE status = 'active'
            AND (${workspaceId}::uuid IS NULL OR workspace_id = ${workspaceId}::uuid)
          ORDER BY activated_at DESC NULLS LAST, id
          LIMIT 1
        `.execute(db);
        const active = registry.rows[0];
        if (active !== undefined) {
          const embedded = await this.options.embedder.embed({
            texts: [input.scenario],
            modelProfile: active.model_profile,
          });
          if (!embedded.ok) {
            return err(embedded.error);
          }
          const first = embedded.value.vectors[0];
          const model = active.embedding_model_version ?? embedded.value.modelVersion;
          if (first !== undefined && model === embedded.value.modelVersion) {
            const literal = vectorLiteral(first);
            if (!literal.ok) {
              return literal;
            }
            const nearest = await searchEmbeddings(db, {
              watermark,
              asOf,
              model,
              vector: literal.value,
              ceiling,
              limit: fetchLimit,
            });
            vector = (await keepDecisions(nearest.map((match) => match.unitId))).slice(
              0,
              input.limit,
            );
          }
        }
      }
      return ok({ lexical, vector });
    } catch (error) {
      return errOf(error);
    }
  }

  async dependantsGraph(
    tx: Tx,
    input: { seedUnitIds: readonly string[]; withdrawnSourceIds: readonly string[] },
  ): Promise<Result<RetractionGraph>> {
    const seeds = ascendingUuids(input.seedUnitIds);
    const sources = ascendingUuids(input.withdrawnSourceIds);
    try {
      const db = txOf(tx);
      const pairs = await sql<{ unit_id: string; dependant_id: string }>`
        WITH RECURSIVE closure(unit_id, dependant_id) AS (
          SELECT s.unit_id, s.dependant_id
          FROM (
            SELECT rel.to_unit AS unit_id, rel.from_unit AS dependant_id
            FROM brain.ku_relation rel
            WHERE rel.status = 'accepted' AND rel.relation = ANY (${[...DEPENDANT_RELATIONS]}::text[])
            UNION
            SELECT e.from_unit_id, e.to_unit_id FROM brain.decision_edge e
          ) s
          WHERE s.unit_id = ANY (${seeds}::uuid[])
          UNION
          SELECT s.unit_id, s.dependant_id
          FROM closure c
          JOIN (
            SELECT rel.to_unit AS unit_id, rel.from_unit AS dependant_id
            FROM brain.ku_relation rel
            WHERE rel.status = 'accepted' AND rel.relation = ANY (${[...DEPENDANT_RELATIONS]}::text[])
            UNION
            SELECT e.from_unit_id, e.to_unit_id FROM brain.decision_edge e
          ) s ON s.unit_id = c.dependant_id
        )
        SELECT unit_id, dependant_id FROM closure ORDER BY unit_id, dependant_id
      `.execute(db);
      const dependants = new Map<string, string[]>();
      const involved = new Set<string>(seeds);
      for (const pair of pairs.rows) {
        const list = dependants.get(pair.unit_id) ?? [];
        list.push(pair.dependant_id);
        dependants.set(pair.unit_id, list);
        involved.add(pair.unit_id);
        involved.add(pair.dependant_id);
      }
      const unitIds = [...involved].sort();
      const originsByUnit = new Map<string, SupportOrigin[]>();
      if (unitIds.length > 0) {
        const evidence = await sql<{
          unit_id: string;
          origin_key: string | null;
          source_key: string;
          authority_class: string | null;
          withdrawn: boolean;
        }>`
          SELECT u.id AS unit_id, s.origin_key, e.source_key, s.authority_class,
                 (e.withdrawn_at IS NOT NULL
                  OR (e.source_id IS NOT NULL AND e.source_id = ANY (${sources}::uuid[]))) AS withdrawn
          FROM brain.knowledge_unit u
          CROSS JOIN LATERAL (
            SELECT r.id
            FROM brain.visible_revisions_of(brain.current_watermark(), ARRAY[u.id]) r
            ORDER BY r.rev DESC
            LIMIT 1
          ) latest
          JOIN brain.ku_evidence e ON e.revision_id = latest.id AND e.stance = 'supports'
          LEFT JOIN work.source s ON s.id = e.source_id
          WHERE u.id = ANY (${unitIds}::uuid[])
          ORDER BY u.id, e.id
        `.execute(db);
        for (const row of evidence.rows) {
          const list = originsByUnit.get(row.unit_id) ?? [];
          list.push({
            originKey: row.origin_key ?? `purged:${row.source_key}`,
            synthetic: row.authority_class === 'synthetic',
            withdrawn: row.withdrawn,
          });
          originsByUnit.set(row.unit_id, list);
        }
      }
      const withdrawnKeys =
        sources.length === 0
          ? { rows: [] as { origin_key: string }[] }
          : await sql<{ origin_key: string }>`
            SELECT DISTINCT origin_key FROM work.source
            WHERE id = ANY (${sources}::uuid[])
            ORDER BY origin_key
          `.execute(db);
      return ok({
        dependants,
        originsByUnit,
        withdrawnOriginKeys: withdrawnKeys.rows.map((row) => row.origin_key),
      });
    } catch (error) {
      return errOf(error);
    }
  }

  /**
   * Marks the units' confidence stale. The withdrawn-support flag itself travels on the re-check
   * proposal the caller stages next, because the review role may not edit proposal validation.
   */
  async markUpstreamWithdrawn(
    tx: Tx,
    unitIds: readonly string[],
    at: Iso8601,
  ): Promise<Result<void>> {
    const ids = ascendingUuids(unitIds);
    if (ids.length === 0) {
      return ok(undefined);
    }
    try {
      await sql`
        UPDATE brain.knowledge_unit
        SET confidence = 'stale', updated_at = ${at}::timestamptz
        WHERE id = ANY (${ids}::uuid[])
      `.execute(txOf(tx));
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }
}
