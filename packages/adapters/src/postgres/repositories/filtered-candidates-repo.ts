// SPDX-License-Identifier: Apache-2.0
/**
 * Candidate queries for retrieval with every hard filter applied before a candidate is ranked into
 * the result. A candidate is a unit of the caller's workspace whose newest revision visible at the
 * pinned watermark is accepted, inside the as-of window, within the classification ceiling and
 * not flagged as having lost its upstream support. The visibility functions decide what is
 * visible; this repository never reads a revision, evidence or changeset table directly, so it
 * works on any runtime role that may call them and never sees staged, blocked or reverted content.
 */

import type { Tx } from '@ambrosio/app-kit';
import type {
  EmbedBatcher,
  HardFilters,
  IndexCandidate,
  IndexUnit,
  RelationEdge,
  RetrievalIndex,
  ShapedRetrievalQuery,
  UnitAnchor,
  UnitPolicyState,
} from '@ambrosio/app-knowledge';
import {
  WITHDRAWN_SUPPORT_FLAG,
  passesHardFilters,
  type ChangeRecord,
  type Classification,
  type FilterableTime,
  type FilterableUnit,
  type RelationKind,
  type UnitStatus,
} from '@ambrosio/domain-knowledge';
import { appError, assertNever, err, ok, type Result } from '@ambrosio/kernel';
import { sql, type RawBuilder, type Transaction } from 'kysely';

import type { Database } from '../db-types.js';
import { txOf } from '../unit-of-work.js';
import {
  CLASSIFICATION_ORDER,
  classificationsUpTo,
  isUuid,
  requireWorkspace,
  servedCeilingOf,
  servedRevisions,
  unitFromRow,
  visibleStates,
  type ServedCeiling,
  type UnitRow,
  type VisibleUnitState,
} from './knowledge-rows.js';
import {
  MAX_SEARCH_FETCH,
  matchUnitKeys,
  searchEmbeddings,
  searchStatements,
  vectorLiteral,
  widenUntil,
} from './knowledge-search.js';
import { errOf, unwrapStored } from './repository-support.js';

const DEFAULT_CONFIDENCE_METHOD: IndexUnit['confidenceMethod'] = 'calibrated-band';
const DEFAULT_CALIBRATION_VERSION = 1;
const DEFAULT_ACTIVITY_FACTOR = 1;

type Scored = { readonly unitId: string; readonly score: number };
type Ranked = { readonly unit: IndexUnit; readonly score: number };

function uniqueNonEmpty(values: readonly string[]): readonly string[] {
  return [...new Set(values.map((value) => value.trim()).filter((value) => value.length > 0))];
}

function rankedScores(best: ReadonlyMap<string, number>): readonly Scored[] {
  return [...best.entries()]
    .map(([unitId, score]) => ({ unitId, score }))
    .sort((left, right) =>
      right.score !== left.score
        ? right.score - left.score
        : left.unitId < right.unitId
          ? -1
          : left.unitId > right.unitId
            ? 1
            : 0,
    );
}

function raise(best: Map<string, number>, unitId: string, score: number): void {
  const known = best.get(unitId);
  if (known === undefined || score > known) {
    best.set(unitId, score);
  }
}

function checkFilters(filters: HardFilters): Result<void> {
  const workspace = requireWorkspace(filters.workspaceId);
  if (!workspace.ok) {
    return workspace;
  }
  if (!Number.isSafeInteger(filters.watermark) || filters.watermark < 0) {
    return err(appError('validation_failed', 'watermark must be a non-negative whole number'));
  }
  if (Number.isNaN(Date.parse(filters.asOfStart)) || Number.isNaN(Date.parse(filters.asOfEnd))) {
    return err(appError('validation_failed', 'as-of window must be valid timestamps'));
  }
  return ok(undefined);
}

function checkQuery(q: ShapedRetrievalQuery): Result<number> {
  const filters = checkFilters(q.filters);
  if (!filters.ok) {
    return filters;
  }
  if (!Number.isInteger(q.limit) || q.limit < 1) {
    return err(appError('validation_failed', 'limit must be a positive whole number'));
  }
  return ok(Math.min(q.limit, MAX_SEARCH_FETCH));
}

function classificationOf(value: string): Classification {
  return CLASSIFICATION_ORDER.find((candidate) => candidate === value) ?? 'restricted';
}

function filterableOf(unit: IndexUnit): FilterableUnit {
  return {
    id: unit.unitId,
    workspaceId: unit.workspaceId,
    brainScope: unit.brainScope,
    effectiveClassification: classificationOf(unit.classification),
    status: unit.unitStatus,
    flags: unit.flags,
    changeset: unit.changeset,
    validFrom: unit.validFrom,
    validTo: unit.validTo,
  };
}

function timeOf(
  value: Date | null,
  precision: FilterableTime['precision'] | null,
): FilterableTime | null {
  if (value === null) {
    return null;
  }
  const resolved = precision ?? 'instant';
  const iso = value.toISOString();
  switch (resolved) {
    case 'year':
      return { value: iso.slice(0, 4), precision: resolved };
    case 'month':
      return { value: iso.slice(0, 7), precision: resolved };
    case 'day':
      return { value: iso.slice(0, 10), precision: resolved };
    case 'instant':
      return { value: iso, precision: resolved };
    default: {
      return assertNever(resolved);
    }
  }
}

type ChangesetRow = {
  readonly id: string;
  readonly watermark: string | null;
  readonly revert_watermark: string | null;
};

function changesetOf(row: ChangesetRow | undefined, watermark: number): IndexUnit['changeset'] {
  if (row === undefined) {
    return { published: false, watermark: 0 };
  }
  const published = row.watermark === null ? null : Number(row.watermark);
  const reverted = row.revert_watermark === null ? null : Number(row.revert_watermark);
  if (published === null) {
    return { published: false, watermark: 0 };
  }
  return {
    published: published <= watermark && (reverted === null || reverted > watermark),
    watermark: published,
  };
}

/** The unit rows an index read may consider: the workspace's own and those of mounted brain scopes. */
export function unitRowsQuery(input: {
  readonly unitIds: readonly string[];
  readonly workspaceId: string;
  readonly brainScopes: readonly string[];
}): RawBuilder<UnitRow> {
  const ids = [...input.unitIds];
  const scopes = [...input.brainScopes];
  return sql<UnitRow>`
    SELECT *
    FROM brain.knowledge_unit
    WHERE id = ANY (${ids}::uuid[])
      AND (workspace_id = ${input.workspaceId}::uuid OR brain_scope = ANY (${scopes}::text[]))
  `;
}

/** Units of the workspace or of a mounted brain scope anchored on a touched path or symbol, the most anchors first. */
export function anchorMatchQuery(input: {
  readonly workspaceId: string;
  readonly brainScopes: readonly string[];
  readonly ceiling: ServedCeiling;
  readonly paths: readonly string[];
  readonly symbols: readonly string[];
  readonly limit: number;
}): RawBuilder<{ unit_id: string; matched: number }> {
  const classifications = [...classificationsUpTo(input.ceiling)];
  const paths = [...input.paths];
  const symbols = [...input.symbols];
  const scopes = [...input.brainScopes];
  return sql<{ unit_id: string; matched: number }>`
    SELECT a.unit_id, count(*)::int AS matched
    FROM brain.code_anchor a
    JOIN brain.knowledge_unit u ON u.id = a.unit_id
    WHERE (u.workspace_id = ${input.workspaceId}::uuid OR u.brain_scope = ANY (${scopes}::text[]))
      AND u.effective_classification = ANY (${classifications}::text[])
      AND (a.path = ANY (${paths}::text[]) OR a.symbol = ANY (${symbols}::text[]))
    GROUP BY a.unit_id
    ORDER BY matched DESC, a.unit_id
    LIMIT ${input.limit}::int
  `;
}

/** Accepted relations of the seeds that are in force at the as-of instant, at the pinned watermark. */
export function relationEdgesQuery(input: {
  readonly watermark: number;
  readonly asOf: string;
  readonly seeds: readonly string[];
}): RawBuilder<{ from_unit: string; to_unit: string; relation: RelationKind }> {
  const seeds = [...input.seeds];
  return sql<{ from_unit: string; to_unit: string; relation: RelationKind }>`
    SELECT rel.from_unit, rel.to_unit, rel.relation
    FROM brain.visible_relations(${input.watermark}::bigint) rel
    WHERE rel.status = 'accepted'
      AND (rel.from_unit = ANY (${seeds}::uuid[]) OR rel.to_unit = ANY (${seeds}::uuid[]))
      AND (rel.valid_from IS NULL OR rel.valid_from <= ${input.asOf}::timestamptz)
      AND (rel.valid_to IS NULL OR rel.valid_to > ${input.asOf}::timestamptz)
    ORDER BY rel.from_unit, rel.to_unit, rel.relation
  `;
}

async function anchorsOf(
  db: Transaction<Database>,
  unitIds: readonly string[],
): Promise<ReadonlyMap<string, readonly UnitAnchor[]>> {
  if (unitIds.length === 0) {
    return new Map();
  }
  const ids = [...unitIds];
  const result = await sql<{ unit_id: string; path: string; blob_sha: string }>`
    SELECT unit_id, path, blob_sha
    FROM brain.code_anchor
    WHERE unit_id = ANY (${ids}::uuid[])
    ORDER BY unit_id, path, id
  `.execute(db);
  const byUnit = new Map<string, UnitAnchor[]>();
  for (const row of result.rows) {
    const anchors = byUnit.get(row.unit_id) ?? [];
    anchors.push({ path: row.path, blobSha: row.blob_sha });
    byUnit.set(row.unit_id, anchors);
  }
  return byUnit;
}

async function changesetsOf(
  db: Transaction<Database>,
  changesetIds: readonly string[],
): Promise<ReadonlyMap<string, ChangesetRow>> {
  if (changesetIds.length === 0) {
    return new Map();
  }
  const ids = [...changesetIds];
  const result = await sql<ChangesetRow>`
    SELECT id, watermark::text AS watermark, revert_watermark::text AS revert_watermark
    FROM brain.changeset
    WHERE id = ANY (${ids}::uuid[])
  `.execute(db);
  return new Map(result.rows.map((row) => [row.id, row]));
}

/** Units that an open proposal reports as having lost every independent origin of support. */
async function withdrawnSupportOf(
  db: Transaction<Database>,
  unitIds: readonly string[],
): Promise<ReadonlySet<string>> {
  if (unitIds.length === 0) {
    return new Set();
  }
  const ids = [...unitIds];
  const result = await sql<{ unit_id: string }>`
    SELECT DISTINCT p.validation -> 'extras' ->> 'targetUnitId' AS unit_id
    FROM work.proposal p
    WHERE p.status = 'open'
      AND p.validation -> 'extras' ->> 'targetUnitId' = ANY (${ids}::text[])
      AND jsonb_exists(p.validation -> 'extras' -> 'flags', ${WITHDRAWN_SUPPORT_FLAG})
  `.execute(db);
  return new Set(result.rows.map((row) => row.unit_id));
}

async function successorsOf(
  db: Transaction<Database>,
  workspaceId: string,
  brainScopes: readonly string[],
  watermark: number,
  successorIds: readonly string[],
): Promise<ReadonlyMap<string, { readonly key: string; readonly revision: number }>> {
  if (successorIds.length === 0) {
    return new Map();
  }
  const ids = [...new Set(successorIds)];
  const scopes = [...brainScopes];
  const states = await visibleStates(db, ids, watermark);
  const keys = await sql<{ id: string; key: string }>`
    SELECT id, key FROM brain.knowledge_unit
    WHERE id = ANY (${ids}::uuid[])
      AND (workspace_id = ${workspaceId}::uuid OR brain_scope = ANY (${scopes}::text[]))
  `.execute(db);
  const successors = new Map<string, { readonly key: string; readonly revision: number }>();
  for (const row of keys.rows) {
    const state = states.get(row.id);
    if (state !== undefined) {
      successors.set(row.id, { key: row.key, revision: state.rev });
    }
  }
  return successors;
}

/**
 * The units the index would serve at the pinned watermark, before the hard filters are applied:
 * those of the workspace (or a mounted brain scope) whose newest visible revision clears the
 * classification ceiling.
 */
async function loadUnits(
  db: Transaction<Database>,
  unitIds: readonly string[],
  filters: HardFilters,
): Promise<ReadonlyMap<string, IndexUnit>> {
  const ceiling = servedCeilingOf(filters.classificationCeiling);
  const wanted = [...new Set(unitIds.filter(isUuid))];
  if (wanted.length === 0) {
    return new Map();
  }
  const rows = await unitRowsQuery({
    unitIds: wanted,
    workspaceId: filters.workspaceId,
    brainScopes: filters.brainScopes,
  }).execute(db);
  const owned = rows.rows.map((row) => row.id);
  const states = await visibleStates(db, owned, filters.watermark);
  const served = await servedRevisions(db, {
    watermark: filters.watermark,
    ceiling,
    unitIds: owned,
    states,
  });
  const servable = owned.filter((id) => served.has(id));
  const anchors = await anchorsOf(db, servable);
  const changesets = await changesetsOf(
    db,
    [...served.values()].flatMap((row) => (row.changeset_id === null ? [] : [row.changeset_id])),
  );
  const withdrawn = await withdrawnSupportOf(db, servable);
  const successors = await successorsOf(
    db,
    filters.workspaceId,
    filters.brainScopes,
    filters.watermark,
    [...states.values()].flatMap((state) =>
      state.superseded_by === null ? [] : [state.superseded_by],
    ),
  );

  const units = new Map<string, IndexUnit>();
  for (const row of rows.rows) {
    const state: VisibleUnitState | undefined = states.get(row.id);
    const revision = served.get(row.id);
    if (state === undefined || revision === undefined) {
      continue;
    }
    const unit = unwrapStored(unitFromRow(row));
    const unitStatus: UnitStatus = state.unit_status;
    units.set(row.id, {
      unitId: row.id,
      unitKey: row.key,
      rev: revision.rev,
      workspaceId: row.workspace_id,
      brainScope: row.brain_scope,
      classification: row.effective_classification,
      unitStatus,
      confidence: row.confidence,
      machineOnly: revision.origin === 'machine' && !state.human_confirmed,
      disputed: row.confidence === 'disputed',
      stale: row.confidence === 'stale',
      flags: withdrawn.has(row.id) ? [WITHDRAWN_SUPPORT_FLAG] : [],
      changeset:
        revision.changeset_id === null
          ? null
          : changesetOf(changesets.get(revision.changeset_id), filters.watermark),
      validFrom: timeOf(revision.valid_from, revision.valid_from_precision),
      validTo: timeOf(revision.valid_to, revision.valid_to_precision),
      statement: revision.statement,
      concepts: unit.scope.concepts,
      successor:
        state.superseded_by === null ? null : (successors.get(state.superseded_by) ?? null),
      originBrain: null,
      anchors: anchors.get(row.id) ?? [],
      activityFactor: DEFAULT_ACTIVITY_FACTOR,
      anchoredCommitCount28d: 0,
      confidenceMethod: DEFAULT_CONFIDENCE_METHOD,
      calibrationVersion: DEFAULT_CALIBRATION_VERSION,
    });
  }
  return units;
}

/** Keeps the scored units that pass every hard filter, in the order given. */
async function surviving(
  db: Transaction<Database>,
  scored: readonly Scored[],
  filters: HardFilters,
): Promise<readonly Ranked[]> {
  const units = await loadUnits(
    db,
    scored.map((entry) => entry.unitId),
    filters,
  );
  const kept: Ranked[] = [];
  for (const entry of scored) {
    const unit = units.get(entry.unitId);
    if (unit !== undefined && passesHardFilters(filterableOf(unit), filters)) {
      kept.push({ unit, score: entry.score });
    }
  }
  return kept;
}

/** Settings of the candidate repository; the semantic channel needs an embedding provider. */
export type FilteredCandidatesOptions = {
  readonly embedder?: EmbedBatcher;
};

/**
 * Kysely implementation of {@link RetrievalIndex}. It is stateless: the role belongs to the
 * transaction passed in, and any role that holds the visibility functions can use it.
 */
export class PgFilteredCandidatesRepository implements RetrievalIndex {
  private readonly embedder: EmbedBatcher | null;

  constructor(options: FilteredCandidatesOptions = {}) {
    this.embedder = options.embedder ?? null;
  }

  /** Full-text matches and trigram matches of statements and unit keys. */
  async lexical(tx: Tx, q: ShapedRetrievalQuery): Promise<Result<readonly IndexCandidate[]>> {
    const limit = checkQuery(q);
    if (!limit.ok) {
      return limit;
    }
    const ceiling = servedCeilingOf(q.filters.classificationCeiling);
    const texts = uniqueNonEmpty(q.shaped.lex);
    if (texts.length === 0) {
      return ok([]);
    }
    try {
      const db = txOf(tx);
      const kept = await widenUntil({
        limit: limit.value,
        fetch: async (fetchLimit) => {
          const best = new Map<string, number>();
          for (const text of texts) {
            const statements = await searchStatements(db, {
              watermark: q.filters.watermark,
              asOf: q.filters.asOfStart,
              query: text,
              ceiling,
              limit: fetchLimit,
            });
            for (const match of statements) {
              raise(best, match.unitId, match.score);
            }
            const keys = await matchUnitKeys(db, {
              workspaceId: q.filters.workspaceId,
              query: text,
              ceiling,
              limit: fetchLimit,
            });
            for (const match of keys) {
              raise(best, match.unitId, match.score);
            }
          }
          return rankedScores(best);
        },
        keep: (rows) => surviving(db, rows, q.filters),
      });
      return ok(kept.map((entry) => entry.unit));
    } catch (error) {
      return errOf(error);
    }
  }

  /** Units anchored on a touched path or a symbol. */
  async structural(tx: Tx, q: ShapedRetrievalQuery): Promise<Result<readonly IndexCandidate[]>> {
    const limit = checkQuery(q);
    if (!limit.ok) {
      return limit;
    }
    const ceiling = servedCeilingOf(q.filters.classificationCeiling);
    const paths = uniqueNonEmpty(q.touchedPaths);
    const symbols = uniqueNonEmpty(q.symbols);
    if (paths.length === 0 && symbols.length === 0) {
      return ok([]);
    }
    try {
      const db = txOf(tx);
      const kept = await widenUntil({
        limit: limit.value,
        fetch: async (fetchLimit) => {
          const found = await anchorMatchQuery({
            workspaceId: q.filters.workspaceId,
            brainScopes: q.filters.brainScopes,
            ceiling,
            paths,
            symbols,
            limit: fetchLimit,
          }).execute(db);
          return found.rows.map((row) => ({ unitId: row.unit_id, score: row.matched }));
        },
        keep: (rows) => surviving(db, rows, q.filters),
      });
      return ok(kept.map((entry) => entry.unit));
    } catch (error) {
      return errOf(error);
    }
  }

  /** Nearest revisions of the workspace's active embedding model. */
  async semantic(tx: Tx, q: ShapedRetrievalQuery): Promise<Result<readonly IndexCandidate[]>> {
    const limit = checkQuery(q);
    if (!limit.ok) {
      return limit;
    }
    const ceiling = servedCeilingOf(q.filters.classificationCeiling);
    const texts = uniqueNonEmpty(q.shaped.vec);
    if (texts.length === 0) {
      return ok([]);
    }
    const embedder = this.embedder;
    if (embedder === null) {
      return ok([]);
    }
    try {
      const db = txOf(tx);
      const registry = await sql<{ model_profile: string; embedding_model_version: string | null }>`
        SELECT model_profile, embedding_model_version
        FROM brain.embedding_index_registry
        WHERE workspace_id = ${q.filters.workspaceId}::uuid AND status = 'active'
        ORDER BY activated_at DESC NULLS LAST, id
        LIMIT 1
      `.execute(db);
      const active = registry.rows[0];
      if (active === undefined) {
        return ok([]);
      }
      const embedded = await embedder.embed({ texts, modelProfile: active.model_profile });
      if (!embedded.ok) {
        return err(embedded.error);
      }
      if (embedded.value.vectors.length !== texts.length) {
        return err(
          appError('schema_mismatch', 'embedding provider returned the wrong vector count'),
        );
      }
      const literals: string[] = [];
      for (const vector of embedded.value.vectors) {
        const literal = vectorLiteral(vector);
        if (!literal.ok) {
          return literal;
        }
        literals.push(literal.value);
      }
      const model = active.embedding_model_version ?? embedded.value.modelVersion;
      if (model !== embedded.value.modelVersion) {
        return ok([]);
      }
      const kept = await widenUntil({
        limit: limit.value,
        fetch: async (fetchLimit) => {
          const nearest = new Map<string, number>();
          for (const vector of literals) {
            const matches = await searchEmbeddings(db, {
              watermark: q.filters.watermark,
              asOf: q.filters.asOfStart,
              model,
              vector,
              ceiling,
              limit: fetchLimit,
            });
            for (const match of matches) {
              raise(nearest, match.unitId, 1 - match.distance);
            }
          }
          return rankedScores(nearest);
        },
        keep: (rows) => surviving(db, rows, q.filters),
      });
      return ok(kept.map((entry) => entry.unit));
    } catch (error) {
      return errOf(error);
    }
  }

  /**
   * Accepted relations between a seed and a neighbour that passes the hard filters. Each stored
   * relation is reported from whichever of its ends is a seed, so a seed reaches both the units it
   * points to and the units that point to it.
   */
  async relations(
    tx: Tx,
    seeds: readonly string[],
    filters: HardFilters,
  ): Promise<Result<readonly RelationEdge[]>> {
    const checked = checkFilters(filters);
    if (!checked.ok) {
      return checked;
    }
    const seedIds = [...new Set(seeds.filter(isUuid))];
    if (seedIds.length === 0) {
      return ok([]);
    }
    try {
      const db = txOf(tx);
      const found = await relationEdgesQuery({
        watermark: filters.watermark,
        asOf: filters.asOfStart,
        seeds: seedIds,
      }).execute(db);
      const seedSet = new Set(seedIds);
      const oriented: { from: string; to: string; kind: RelationKind }[] = [];
      for (const row of found.rows) {
        if (seedSet.has(row.from_unit)) {
          oriented.push({ from: row.from_unit, to: row.to_unit, kind: row.relation });
        }
        if (seedSet.has(row.to_unit)) {
          oriented.push({ from: row.to_unit, to: row.from_unit, kind: row.relation });
        }
      }
      const neighbours = await loadUnits(
        db,
        oriented.map((edge) => edge.to),
        filters,
      );
      const edges = new Map<string, RelationEdge>();
      for (const edge of oriented) {
        const neighbour = neighbours.get(edge.to);
        if (neighbour === undefined || !passesHardFilters(filterableOf(neighbour), filters)) {
          continue;
        }
        edges.set(`${edge.from}|${edge.to}|${edge.kind}`, {
          from: edge.from,
          to: edge.to,
          kind: edge.kind,
          neighbour,
        });
      }
      return ok(
        [...edges.values()].sort((left, right) =>
          left.from !== right.from
            ? left.from < right.from
              ? -1
              : 1
            : left.to !== right.to
              ? left.to < right.to
                ? -1
                : 1
              : left.kind < right.kind
                ? -1
                : left.kind > right.kind
                  ? 1
                  : 0,
        ),
      );
    } catch (error) {
      return errOf(error);
    }
  }

  /** Accepted relations per unit, in either direction, at the current watermark. */
  async degrees(tx: Tx, unitIds: readonly string[]): Promise<Result<ReadonlyMap<string, number>>> {
    const ids = [...new Set(unitIds.filter(isUuid))];
    if (ids.length === 0) {
      return ok(new Map());
    }
    try {
      const result = await sql<{ unit_id: string; degree: number }>`
        SELECT d.unit_id, count(*)::int AS degree
        FROM (
          SELECT r.from_unit AS unit_id FROM brain.visible_relation r
          WHERE r.status = 'accepted' AND r.from_unit = ANY (${ids}::uuid[])
          UNION ALL
          SELECT r.to_unit AS unit_id FROM brain.visible_relation r
          WHERE r.status = 'accepted' AND r.to_unit = ANY (${ids}::uuid[])
        ) d
        GROUP BY d.unit_id
      `.execute(txOf(tx));
      const degrees = new Map<string, number>(ids.map((id) => [id, 0]));
      for (const row of result.rows) {
        degrees.set(row.unit_id, row.degree);
      }
      return ok(degrees);
    } catch (error) {
      return errOf(error);
    }
  }

  async currentEpoch(tx: Tx, workspaceId: string): Promise<Result<number>> {
    const checked = requireWorkspace(workspaceId);
    if (!checked.ok) {
      return checked;
    }
    try {
      const result = await sql<{ value: string | null }>`
        SELECT brain.current_epoch()::text AS value
      `.execute(txOf(tx));
      return counterOf(result.rows[0]?.value, 'visibility epoch');
    } catch (error) {
      return errOf(error);
    }
  }

  async currentWatermark(tx: Tx, workspaceId: string): Promise<Result<number>> {
    const checked = requireWorkspace(workspaceId);
    if (!checked.ok) {
      return checked;
    }
    try {
      const result = await sql<{ value: string | null }>`
        SELECT brain.current_watermark()::text AS value
      `.execute(txOf(tx));
      return counterOf(result.rows[0]?.value, 'changeset watermark');
    } catch (error) {
      return errOf(error);
    }
  }

  async policyOf(
    tx: Tx,
    unitIds: readonly string[],
  ): Promise<Result<ReadonlyMap<string, UnitPolicyState>>> {
    const ids = [...new Set(unitIds.filter(isUuid))];
    if (ids.length === 0) {
      return ok(new Map());
    }
    try {
      const result = await sql<{
        unit_id: string;
        workspace_id: string;
        effective_classification: string;
        unit_status: UnitStatus;
      }>`
        SELECT s.unit_id, u.workspace_id, u.effective_classification, s.unit_status
        FROM brain.visible_units_of(brain.current_watermark(), ${ids}::uuid[]) s
        JOIN brain.knowledge_unit u ON u.id = s.unit_id
      `.execute(txOf(tx));
      return ok(
        new Map(
          result.rows.map((row) => [
            row.unit_id,
            {
              workspaceId: row.workspace_id,
              classification: row.effective_classification,
              unitStatus: row.unit_status,
            },
          ]),
        ),
      );
    } catch (error) {
      return errOf(error);
    }
  }

  /**
   * Revisions published and contradictions accepted after `fromWatermark` up to `toWatermark`,
   * for units of the workspace that are not restricted, oldest changeset first.
   */
  async changesBetween(
    tx: Tx,
    input: {
      readonly workspaceId: string;
      readonly fromWatermark: number;
      readonly toWatermark: number;
    },
  ): Promise<Result<readonly ChangeRecord[]>> {
    const checked = requireWorkspace(input.workspaceId);
    if (!checked.ok) {
      return checked;
    }
    const { fromWatermark, toWatermark } = input;
    if (
      !Number.isSafeInteger(fromWatermark) ||
      !Number.isSafeInteger(toWatermark) ||
      fromWatermark < 0 ||
      toWatermark < fromWatermark
    ) {
      return err(
        appError(
          'validation_failed',
          'the watermark window must be whole numbers in ascending order',
        ),
      );
    }
    if (toWatermark === fromWatermark) {
      return ok([]);
    }
    try {
      const db = txOf(tx);
      const revisions = await sql<{
        unit_id: string;
        key: string;
        rev: number;
        unit_status: UnitStatus;
        superseded_by: string | null;
        watermark: string;
      }>`
        SELECT r.unit_id, u.key, r.rev, r.unit_status, r.superseded_by, c.watermark::text AS watermark
        FROM brain.visible_revisions(${toWatermark}::bigint) r
        JOIN brain.changeset c ON c.id = r.changeset_id
        JOIN brain.knowledge_unit u ON u.id = r.unit_id
        WHERE u.workspace_id = ${input.workspaceId}::uuid
          AND u.effective_classification <> 'restricted'
          AND c.watermark > ${fromWatermark}::bigint
          AND c.watermark <= ${toWatermark}::bigint
        ORDER BY c.watermark, u.key, r.rev
      `.execute(db);
      const contradictions = await sql<{
        from_unit: string;
        to_unit: string;
        from_key: string;
        to_key: string;
        watermark: string;
      }>`
        SELECT rel.from_unit, rel.to_unit, fu.key AS from_key, tu.key AS to_key,
               c.watermark::text AS watermark
        FROM brain.visible_relations(${toWatermark}::bigint) rel
        JOIN brain.changeset c ON c.id = rel.changeset_id
        JOIN brain.knowledge_unit fu ON fu.id = rel.from_unit
        JOIN brain.knowledge_unit tu ON tu.id = rel.to_unit
        WHERE rel.relation = 'contradicts'
          AND rel.status = 'accepted'
          AND fu.workspace_id = ${input.workspaceId}::uuid
          AND tu.workspace_id = ${input.workspaceId}::uuid
          AND fu.effective_classification <> 'restricted'
          AND tu.effective_classification <> 'restricted'
          AND c.watermark > ${fromWatermark}::bigint
          AND c.watermark <= ${toWatermark}::bigint
        ORDER BY c.watermark, fu.key, tu.key
      `.execute(db);

      const successorIds = revisions.rows.flatMap((row) =>
        row.superseded_by === null ? [] : [row.superseded_by],
      );
      const successors = await successorsOf(db, input.workspaceId, [], toWatermark, successorIds);
      const endpoints = await visibleStates(
        db,
        contradictions.rows.flatMap((row) => [row.from_unit, row.to_unit]),
        toWatermark,
      );

      const changes: { readonly watermark: number; readonly record: ChangeRecord }[] = [];
      for (const row of revisions.rows) {
        const watermark = Number(row.watermark);
        if (row.unit_status === 'superseded') {
          const successor =
            row.superseded_by === null ? undefined : successors.get(row.superseded_by);
          if (successor !== undefined) {
            changes.push({
              watermark,
              record: {
                kind: 'superseded',
                key: row.key,
                revision: row.rev,
                otherKey: successor.key,
                otherRevision: successor.revision,
              },
            });
            continue;
          }
          changes.push({
            watermark,
            record: { kind: 'deprecated', key: row.key, revision: row.rev },
          });
          continue;
        }
        changes.push({
          watermark,
          record: {
            kind: row.unit_status === 'deprecated' ? 'deprecated' : 'accepted',
            key: row.key,
            revision: row.rev,
          },
        });
      }
      for (const row of contradictions.rows) {
        const from = endpoints.get(row.from_unit);
        const to = endpoints.get(row.to_unit);
        if (from === undefined || to === undefined) {
          continue;
        }
        changes.push({
          watermark: Number(row.watermark),
          record: {
            kind: 'contradicted',
            key: row.from_key,
            revision: from.rev,
            otherKey: row.to_key,
            otherRevision: to.rev,
          },
        });
      }
      return ok(
        changes
          .map((change, index) => ({ ...change, index }))
          .sort((left, right) =>
            left.watermark !== right.watermark
              ? left.watermark - right.watermark
              : left.index - right.index,
          )
          .map((change) => change.record),
      );
    } catch (error) {
      return errOf(error);
    }
  }
}

function counterOf(value: string | null | undefined, what: string): Result<number> {
  const parsed = value === null || value === undefined ? Number.NaN : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    return err(appError('schema_mismatch', `${what} is not a readable counter`));
  }
  return ok(parsed);
}
