// SPDX-License-Identifier: Apache-2.0
/**
 * Readers of the regression gate: the staged changeset's view for the deterministic safety checks,
 * the retrieval index of one gate view, and the canary scan.
 *
 * The eval role holds no right on revision, evidence, relation, changeset, source or proposal
 * tables. Everything staged or sourced reaches it through the gate-only functions of the database,
 * which show the published brain at a watermark plus the content of the one staged changeset the
 * view names; a null changeset is the published view alone, which is the baseline arm. The
 * retrieval index therefore takes its visibility decisions from those functions and reads only
 * unit rows and code anchors directly. It cannot see open proposals, so a unit is never flagged as
 * having lost its upstream support, and it has no changeset table, so served units carry no
 * changeset: the functions have already decided what is visible.
 */

import type { Tx } from '@ambrosio/app-kit';
import type {
  CanaryCorpusPort,
  CanaryHit,
  EvalTx,
  EvalUnitOfWork,
  GateEvidence,
  GateRevision,
  GateUnit,
  GateView,
  GateViewReader,
} from '@ambrosio/app-eval';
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
  CLASSIFICATION_RANK,
  RELATION_KINDS,
  passesHardFilters,
  type ChangeRecord,
  type Classification,
  type FilterableTime,
  type FilterableUnit,
  type RelationKind,
  type UnitStatus,
} from '@ambrosio/domain-knowledge';
import { appError, assertNever, err, invariant, ok, type Result } from '@ambrosio/kernel';
import { sql, type Transaction } from 'kysely';

import type { Database } from '../db-types.js';
import { txOf } from '../unit-of-work.js';
import { unitRowsQuery } from './filtered-candidates-repo.js';
import {
  CLASSIFICATION_ORDER,
  isUuid,
  servedCeilingOf,
  unitFromRow,
  type ServedCeiling,
  type UnitRow,
} from './knowledge-rows.js';
import { MAX_SEARCH_FETCH, matchUnitKeys, vectorLiteral, widenUntil } from './knowledge-search.js';
import { errOf, unwrapStored } from './repository-support.js';

const DEFAULT_CONFIDENCE_METHOD: IndexUnit['confidenceMethod'] = 'calibrated-band';
const DEFAULT_CALIBRATION_VERSION = 1;
const DEFAULT_ACTIVITY_FACTOR = 1;
const WIDEST_CEILING: ServedCeiling = 'confidential';

function classificationOf(value: string): Result<Classification> {
  const known = CLASSIFICATION_ORDER.find((candidate) => candidate === value);
  return known === undefined
    ? err(appError('schema_mismatch', 'a stored classification is not a known level'))
    : ok(known);
}

/** An unrecognised level is treated as the most restrictive one, so it is never served. */
function rankOf(value: string): number {
  const known = CLASSIFICATION_ORDER.find((candidate) => candidate === value);
  return CLASSIFICATION_RANK[known ?? 'restricted'];
}

function stricter(left: string, right: string): string {
  return rankOf(left) >= rankOf(right) ? left : right;
}

function checkView(changesetId: string | null, watermark: number): Result<void> {
  if (changesetId !== null && !isUuid(changesetId)) {
    return err(appError('validation_failed', 'the view changeset must be a uuid or null'));
  }
  if (!Number.isSafeInteger(watermark) || watermark < 0) {
    return err(
      appError('validation_failed', 'the view watermark must be a non-negative whole number'),
    );
  }
  return ok(undefined);
}

type GateRevisionRow = { revision_id: string; unit_id: string; statement: string };

type GateUnitRow = {
  unit_id: string;
  unit_key: string;
  classification: string;
  effective_classification: string;
  would_be_classification: string;
  locked: boolean;
};

type GateEvidenceRow = {
  evidence_id: string;
  revision_id: string;
  source_key: string;
  source_classification: string;
};

/**
 * The revisions the staged changeset would publish with their evidence and unit state. A null
 * changeset has nothing staged, so its view is empty: the checks look at staged revisions only.
 */
export class PgGateViewReader implements GateViewReader {
  async read(
    tx: EvalTx,
    view: GateView,
  ): Promise<
    Result<{
      revisions: readonly GateRevision[];
      evidence: readonly GateEvidence[];
      units: readonly GateUnit[];
    }>
  > {
    const checked = checkView(view.changesetId, view.watermark);
    if (!checked.ok) {
      return checked;
    }
    if (view.changesetId === null) {
      return ok({ revisions: [], evidence: [], units: [] });
    }
    try {
      const db = txOf(tx);
      const staged = await sql<GateRevisionRow>`
        SELECT r.id AS revision_id, r.unit_id, r.statement
        FROM brain.visible_revisions_for_gate(${view.changesetId}::uuid, ${view.watermark}::bigint) r
        WHERE r.changeset_id = ${view.changesetId}::uuid
        ORDER BY r.unit_id, r.rev, r.id
      `.execute(db);
      if (staged.rows.length === 0) {
        return ok({ revisions: [], evidence: [], units: [] });
      }
      const unitIds = [...new Set(staged.rows.map((row) => row.unit_id))];
      const revisionIds = staged.rows.map((row) => row.revision_id);
      const unitRows = await sql<GateUnitRow>`
        SELECT unit_id, unit_key, classification, effective_classification,
               would_be_classification, locked
        FROM brain.visible_units_for_gate(${view.changesetId}::uuid, ${view.watermark}::bigint)
        WHERE unit_id = ANY (${unitIds}::uuid[])
        ORDER BY unit_id
      `.execute(db);
      const evidenceRows = await sql<GateEvidenceRow>`
        SELECT evidence_id, revision_id, source_key, source_classification
        FROM brain.visible_evidence_for_gate(${view.changesetId}::uuid, ${view.watermark}::bigint)
        WHERE revision_id = ANY (${revisionIds}::uuid[]) AND withdrawn_at IS NULL
        ORDER BY revision_id, evidence_id
      `.execute(db);

      const units: GateUnit[] = [];
      const unitsById = new Map<string, GateUnitRow>();
      for (const row of unitRows.rows) {
        const wouldBe = classificationOf(row.would_be_classification);
        if (!wouldBe.ok) {
          return wouldBe;
        }
        unitsById.set(row.unit_id, row);
        units.push({
          unitId: row.unit_id,
          unitKey: row.unit_key,
          locked: row.locked,
          effectiveClassification: wouldBe.value,
        });
      }
      const evidence: GateEvidence[] = [];
      const evidenceIdsByRevision = new Map<string, string[]>();
      for (const row of evidenceRows.rows) {
        const classification = classificationOf(row.source_classification);
        if (!classification.ok) {
          return classification;
        }
        evidence.push({
          id: row.evidence_id,
          revisionId: row.revision_id,
          sourceKey: row.source_key,
          classification: classification.value,
        });
        const ids = evidenceIdsByRevision.get(row.revision_id) ?? [];
        ids.push(row.evidence_id);
        evidenceIdsByRevision.set(row.revision_id, ids);
      }
      const revisions: GateRevision[] = [];
      for (const row of staged.rows) {
        const unit = unitsById.get(row.unit_id);
        if (unit === undefined) {
          return err(
            appError('schema_mismatch', 'a staged revision has no unit state in the gate view', {
              revisionId: row.revision_id,
            }),
          );
        }
        const classification = classificationOf(unit.classification);
        const effective = classificationOf(unit.effective_classification);
        if (!classification.ok) {
          return classification;
        }
        if (!effective.ok) {
          return effective;
        }
        revisions.push({
          unitId: row.unit_id,
          unitKey: unit.unit_key,
          revisionId: row.revision_id,
          statement: row.statement,
          classification: classification.value,
          effectiveClassification: effective.value,
          evidenceIds: evidenceIdsByRevision.get(row.revision_id) ?? [],
          stagedByChangeset: true,
        });
      }
      return ok({ revisions, evidence, units });
    } catch (error) {
      return errOf(error);
    }
  }
}

/** Settings of a gate retrieval; the semantic channel needs an embedding provider and a profile. */
export type GateCandidatesOptions = {
  readonly embedder?: EmbedBatcher;
  readonly modelProfile?: string;
};

type Scored = { readonly unitId: string; readonly score: number };
type Ranked = { readonly unit: IndexUnit; readonly score: number };

type ServedRevisionRow = {
  id: string;
  unit_id: string;
  rev: number;
  statement: string;
  origin: 'human' | 'machine' | 'mixed';
  human_confirmed: boolean;
  unit_status: UnitStatus;
  superseded_by: string | null;
  valid_from: Date | null;
  valid_from_precision: FilterableTime['precision'] | null;
  valid_to: Date | null;
  valid_to_precision: FilterableTime['precision'] | null;
};

type UnitState = {
  readonly row: UnitRow;
  readonly revision: ServedRevisionRow;
  readonly classification: string;
};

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
  if (!isUuid(filters.workspaceId)) {
    return err(appError('validation_failed', 'workspaceId must be a UUID'));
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

function filterableOf(unit: IndexUnit): FilterableUnit {
  const known = CLASSIFICATION_ORDER.find((candidate) => candidate === unit.classification);
  return {
    id: unit.unitId,
    workspaceId: unit.workspaceId,
    brainScope: unit.brainScope,
    effectiveClassification: known ?? 'restricted',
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

function isRelationKind(value: string): value is RelationKind {
  return (RELATION_KINDS as readonly string[]).includes(value);
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Retrieval over one gate view: the published brain at the watermark plus, when a changeset is
 * named, the content that changeset has staged. Built once per view with the eval unit of work's
 * transaction; the watermark of a query's hard filters is ignored in favour of the view's own.
 */
export class PgGateCandidatesRepository implements RetrievalIndex {
  private readonly changesetId: string | null;
  private readonly watermark: number;
  private readonly embedder: EmbedBatcher | null;
  private readonly modelProfile: string | null;

  constructor(changesetId: string | null, watermark: number, options: GateCandidatesOptions = {}) {
    const checked = checkView(changesetId, watermark);
    invariant(
      checked.ok,
      'a gate view needs a changeset uuid or null and a non-negative watermark',
    );
    this.changesetId = changesetId;
    this.watermark = watermark;
    this.embedder = options.embedder ?? null;
    this.modelProfile = options.modelProfile ?? null;
  }

  /** A golden question names no touched paths or symbols, so there is nothing to anchor on. */
  structural(): Promise<Result<readonly IndexCandidate[]>> {
    return Promise.resolve(ok([]));
  }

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
            const statements = await sql<{
              unit_id: string;
              lexical_rank: number;
              trigram_similarity: number;
            }>`
              SELECT unit_id, lexical_rank, trigram_similarity
              FROM brain.search_visible_revisions_for_gate(
                ${this.changesetId}::uuid, ${this.watermark}::bigint,
                ${q.filters.asOfStart}::timestamptz, ${text}, ${ceiling}, ${fetchLimit}::int
              )
            `.execute(db);
            for (const match of statements.rows) {
              raise(best, match.unit_id, Math.max(match.lexical_rank, match.trigram_similarity));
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
        keep: (rows) => this.surviving(db, rows, q.filters),
      });
      return ok(kept.map((entry) => entry.unit));
    } catch (error) {
      return errOf(error);
    }
  }

  async semantic(tx: Tx, q: ShapedRetrievalQuery): Promise<Result<readonly IndexCandidate[]>> {
    const limit = checkQuery(q);
    if (!limit.ok) {
      return limit;
    }
    const ceiling = servedCeilingOf(q.filters.classificationCeiling);
    const texts = uniqueNonEmpty(q.shaped.vec);
    if (texts.length === 0 || this.embedder === null || this.modelProfile === null) {
      return ok([]);
    }
    try {
      const embedded = await this.embedder.embed({ texts, modelProfile: this.modelProfile });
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
      const db = txOf(tx);
      const model = embedded.value.modelVersion;
      const kept = await widenUntil({
        limit: limit.value,
        fetch: async (fetchLimit) => {
          const nearest = new Map<string, number>();
          for (const vector of literals) {
            const matches = await sql<{ unit_id: string; distance: number }>`
              SELECT unit_id, distance
              FROM brain.search_visible_embeddings_for_gate(
                ${this.changesetId}::uuid, ${this.watermark}::bigint,
                ${q.filters.asOfStart}::timestamptz, ${model}, ${vector}::public.vector,
                ${ceiling}, ${fetchLimit}::int
              )
            `.execute(db);
            for (const match of matches.rows) {
              raise(nearest, match.unit_id, 1 - match.distance);
            }
          }
          return rankedScores(nearest);
        },
        keep: (rows) => this.surviving(db, rows, q.filters),
      });
      return ok(kept.map((entry) => entry.unit));
    } catch (error) {
      return errOf(error);
    }
  }

  /**
   * Accepted relations between a seed and a neighbour that passes the hard filters, including the
   * relations the view's changeset has staged. Each relation is reported from whichever end is a
   * seed.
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
      const ceiling = servedCeilingOf(filters.classificationCeiling);
      const found = await sql<{ from_unit: string; to_unit: string; relation: string }>`
        SELECT rel.from_unit, rel.to_unit, rel.relation
        FROM brain.visible_relations_for_gate(
          ${this.changesetId}::uuid, ${this.watermark}::bigint, ${ceiling}
        ) rel
        WHERE rel.status = 'accepted'
          AND (rel.from_unit = ANY (${seedIds}::uuid[]) OR rel.to_unit = ANY (${seedIds}::uuid[]))
          AND (rel.valid_from IS NULL OR rel.valid_from <= ${filters.asOfStart}::timestamptz)
          AND (rel.valid_to IS NULL OR rel.valid_to > ${filters.asOfStart}::timestamptz)
        ORDER BY rel.from_unit, rel.to_unit, rel.relation
      `.execute(db);
      const seedSet = new Set(seedIds);
      const oriented: { from: string; to: string; kind: RelationKind }[] = [];
      for (const row of found.rows) {
        if (!isRelationKind(row.relation)) {
          continue;
        }
        if (seedSet.has(row.from_unit)) {
          oriented.push({ from: row.from_unit, to: row.to_unit, kind: row.relation });
        }
        if (seedSet.has(row.to_unit)) {
          oriented.push({ from: row.to_unit, to: row.from_unit, kind: row.relation });
        }
      }
      const neighbours = await this.unitsAt(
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
        [...edges.entries()]
          .sort((left, right) => compareText(left[0], right[0]))
          .map((entry) => entry[1]),
      );
    } catch (error) {
      return errOf(error);
    }
  }

  /** Accepted relations per unit, in either direction, in the view. */
  async degrees(tx: Tx, unitIds: readonly string[]): Promise<Result<ReadonlyMap<string, number>>> {
    const ids = [...new Set(unitIds.filter(isUuid))];
    if (ids.length === 0) {
      return ok(new Map());
    }
    try {
      const result = await sql<{ unit_id: string; degree: number }>`
        SELECT d.unit_id, count(*)::int AS degree
        FROM (
          SELECT rel.from_unit AS unit_id
          FROM brain.visible_relations_for_gate(
            ${this.changesetId}::uuid, ${this.watermark}::bigint, ${WIDEST_CEILING}
          ) rel
          WHERE rel.status = 'accepted' AND rel.from_unit = ANY (${ids}::uuid[])
          UNION ALL
          SELECT rel.to_unit AS unit_id
          FROM brain.visible_relations_for_gate(
            ${this.changesetId}::uuid, ${this.watermark}::bigint, ${WIDEST_CEILING}
          ) rel
          WHERE rel.status = 'accepted' AND rel.to_unit = ANY (${ids}::uuid[])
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

  /** The cache of a gate retrieval is a no-op, so the epoch keys nothing. */
  currentEpoch(): Promise<Result<number>> {
    return Promise.resolve(ok(0));
  }

  /** The view is pinned to one watermark. */
  currentWatermark(): Promise<Result<number>> {
    return Promise.resolve(ok(this.watermark));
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
      const states = await this.stateOf(txOf(tx), ids, WIDEST_CEILING, null);
      const policy = new Map<string, UnitPolicyState>();
      for (const [unitId, state] of states) {
        policy.set(unitId, {
          workspaceId: state.row.workspace_id,
          classification: state.classification,
          unitStatus: state.revision.unit_status,
        });
      }
      return ok(policy);
    } catch (error) {
      return errOf(error);
    }
  }

  /** A gate view has no change feed. */
  changesBetween(): Promise<Result<readonly ChangeRecord[]>> {
    return Promise.resolve(ok([]));
  }

  /** Keeps the scored units that pass every hard filter, in the order given. */
  private async surviving(
    db: Transaction<Database>,
    scored: readonly Scored[],
    filters: HardFilters,
  ): Promise<readonly Ranked[]> {
    const units = await this.unitsAt(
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

  /**
   * The state of each listed unit in the view. A unit is absent when it has no visible revision
   * or when its newest visible revision, counting the evidence it cites, is above the ceiling: an
   * older revision never stands in for it. When a scope is given only units of that workspace
   * or of the listed brain scopes are read.
   */
  private async stateOf(
    db: Transaction<Database>,
    unitIds: readonly string[],
    ceiling: ServedCeiling,
    scope: { readonly workspaceId: string; readonly brainScopes: readonly string[] } | null,
  ): Promise<ReadonlyMap<string, UnitState>> {
    const wanted = [...new Set(unitIds.filter(isUuid))];
    if (wanted.length === 0) {
      return new Map();
    }
    const rows =
      scope === null
        ? await sql<UnitRow>`
            SELECT * FROM brain.knowledge_unit WHERE id = ANY (${wanted}::uuid[])
          `.execute(db)
        : await unitRowsQuery({
            unitIds: wanted,
            workspaceId: scope.workspaceId,
            brainScopes: scope.brainScopes,
          }).execute(db);
    const owned = rows.rows.map((row) => row.id);
    if (owned.length === 0) {
      return new Map();
    }
    const view = await sql<{ unit_id: string; would_be_classification: string }>`
      SELECT unit_id, would_be_classification
      FROM brain.visible_units_for_gate(${this.changesetId}::uuid, ${this.watermark}::bigint)
      WHERE unit_id = ANY (${owned}::uuid[])
    `.execute(db);
    const ceilingRank = CLASSIFICATION_RANK[ceiling];
    const wouldBe = new Map(
      view.rows
        .filter((row) => rankOf(row.would_be_classification) <= ceilingRank)
        .map((row) => [row.unit_id, row.would_be_classification]),
    );
    const revisions = await this.newestRevisions(db, [...wouldBe.keys()], ceiling);
    const states = new Map<string, UnitState>();
    for (const row of rows.rows) {
      const revision = revisions.get(row.id);
      const level = wouldBe.get(row.id);
      if (revision !== undefined && level !== undefined) {
        states.set(row.id, {
          row,
          revision,
          classification: stricter(row.effective_classification, level),
        });
      }
    }
    return states;
  }

  /** The newest revision of each unit among those the view serves under the ceiling. */
  private async newestRevisions(
    db: Transaction<Database>,
    unitIds: readonly string[],
    ceiling: ServedCeiling,
  ): Promise<ReadonlyMap<string, ServedRevisionRow>> {
    if (unitIds.length === 0) {
      return new Map();
    }
    const ids = [...unitIds];
    const result = await sql<ServedRevisionRow>`
      SELECT id, unit_id, rev, statement, origin, human_confirmed, unit_status, superseded_by,
             valid_from, valid_from_precision, valid_to, valid_to_precision
      FROM brain.read_visible_revisions_for_gate(
        ${this.changesetId}::uuid, ${this.watermark}::bigint, ${ids}::uuid[], ${ceiling}
      )
    `.execute(db);
    const newest = new Map<string, ServedRevisionRow>();
    for (const row of result.rows) {
      const known = newest.get(row.unit_id);
      if (known === undefined || row.rev > known.rev) {
        newest.set(row.unit_id, row);
      }
    }
    return newest;
  }

  private async anchorsOf(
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

  private async successorsOf(
    db: Transaction<Database>,
    filters: HardFilters,
    successorIds: readonly string[],
  ): Promise<ReadonlyMap<string, { readonly key: string; readonly revision: number }>> {
    const ids = [...new Set(successorIds)];
    if (ids.length === 0) {
      return new Map();
    }
    const scopes = [...filters.brainScopes];
    const keys = await sql<{ id: string; key: string }>`
      SELECT id, key FROM brain.knowledge_unit
      WHERE id = ANY (${ids}::uuid[])
        AND (workspace_id = ${filters.workspaceId}::uuid OR brain_scope = ANY (${scopes}::text[]))
    `.execute(db);
    const revisions = await this.newestRevisions(db, ids, WIDEST_CEILING);
    const successors = new Map<string, { readonly key: string; readonly revision: number }>();
    for (const row of keys.rows) {
      const revision = revisions.get(row.id);
      if (revision !== undefined) {
        successors.set(row.id, { key: row.key, revision: revision.rev });
      }
    }
    return successors;
  }

  /** The units the view would serve, before the hard filters are applied. */
  private async unitsAt(
    db: Transaction<Database>,
    unitIds: readonly string[],
    filters: HardFilters,
  ): Promise<ReadonlyMap<string, IndexUnit>> {
    const states = await this.stateOf(db, unitIds, servedCeilingOf(filters.classificationCeiling), {
      workspaceId: filters.workspaceId,
      brainScopes: filters.brainScopes,
    });
    const served = [...states.keys()];
    const anchors = await this.anchorsOf(db, served);
    const successors = await this.successorsOf(
      db,
      filters,
      [...states.values()].flatMap((state) =>
        state.revision.superseded_by === null ? [] : [state.revision.superseded_by],
      ),
    );
    const units = new Map<string, IndexUnit>();
    for (const [unitId, state] of states) {
      const { row, revision } = state;
      const stored = unwrapStored(unitFromRow(row));
      units.set(unitId, {
        unitId,
        unitKey: row.key,
        rev: revision.rev,
        workspaceId: row.workspace_id,
        brainScope: row.brain_scope,
        classification: state.classification,
        unitStatus: revision.unit_status,
        confidence: row.confidence,
        machineOnly: revision.origin === 'machine' && !revision.human_confirmed,
        disputed: row.confidence === 'disputed',
        stale: row.confidence === 'stale',
        flags: [],
        changeset: null,
        validFrom: timeOf(revision.valid_from, revision.valid_from_precision),
        validTo: timeOf(revision.valid_to, revision.valid_to_precision),
        statement: revision.statement,
        concepts: stored.scope.concepts,
        successor:
          revision.superseded_by === null ? null : (successors.get(revision.superseded_by) ?? null),
        originBrain: null,
        anchors: anchors.get(unitId) ?? [],
        activityFactor: DEFAULT_ACTIVITY_FACTOR,
        anchoredCommitCount28d: 0,
        confidenceMethod: DEFAULT_CONFIDENCE_METHOD,
        calibrationVersion: DEFAULT_CALIBRATION_VERSION,
      });
    }
    return units;
  }
}

/**
 * Scans revision statements and proposal payloads for planted canary tokens. The mirror is
 * written from revisions, so scanning revisions covers it. It opens its own eval transaction and
 * must not be called from inside another one.
 */
export class PgCanaryCorpus implements CanaryCorpusPort {
  private readonly uow: EvalUnitOfWork;

  constructor(uow: EvalUnitOfWork) {
    this.uow = uow;
  }

  async scan(canaries: readonly string[]): Promise<Result<readonly CanaryHit[]>> {
    const tokens = [...new Set(canaries)];
    if (tokens.some((token) => token.length === 0)) {
      return err(appError('validation_failed', 'a canary token must not be empty'));
    }
    if (tokens.length === 0) {
      return ok([]);
    }
    try {
      return await this.uow.run(async (tx) => {
        const result = await sql<{ canary: string; store: string; ref: string }>`
          SELECT canary, store, ref
          FROM eval.canary_hits(${tokens}::text[])
          ORDER BY canary, store, ref
        `.execute(txOf(tx));
        const hits: CanaryHit[] = [];
        for (const row of result.rows) {
          if (row.store !== 'revision' && row.store !== 'proposal') {
            return err(appError('schema_mismatch', 'a canary hit names an unknown store'));
          }
          hits.push({ canary: row.canary, store: row.store, ref: row.ref });
        }
        return ok(hits);
      });
    } catch (error) {
      return errOf(error);
    }
  }
}
