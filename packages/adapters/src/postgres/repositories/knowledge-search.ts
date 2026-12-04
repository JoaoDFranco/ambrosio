// SPDX-License-Identifier: Apache-2.0
/**
 * Search building blocks over the published knowledge view, the retrieval cache and the ingestion
 * neighbour lookup. The candidate readers sit behind the visibility functions, which apply the
 * watermark, the validity window, the classification ceiling and the accepted-status rule inside
 * the database; none of them knows about workspaces, so every caller keeps only the units of its
 * own workspace and asks for more rows when too few survive.
 */

import type { Tx } from '@ambrosio/app-kit';
import type {
  CachedHit,
  CachedRetrieval,
  IngestDedupeLookup,
  NeighbourUnit,
  RetrievalCache,
} from '@ambrosio/app-knowledge';
import { appError, assertNever, err, ok, type Clock, type Result } from '@ambrosio/kernel';
import { Type } from '@sinclair/typebox';
import { sql, type RawBuilder, type Transaction } from 'kysely';

import type { Database, Json } from '../db-types.js';
import { txOf } from '../unit-of-work.js';
import {
  classificationsUpTo,
  isUuid,
  requireWorkspace,
  servedRevisions,
  visibleStates,
  type ServedCeiling,
} from './knowledge-rows.js';
import { decodeStored, errOf, isoOf, jsonbOf } from './repository-support.js';

/**
 * The default pg_trgm similarity threshold. The statement search function applies the same value
 * for the duration of its call, and key matching applies it explicitly.
 */
export const TRIGRAM_MIN_SIMILARITY = 0.3;

/** How many times the requested limit each successive attempt asks a search function for. */
const WIDENING_FACTORS: readonly number[] = [1, 4, 16, 64];

/** The most rows a single search function call is asked for. */
export const MAX_SEARCH_FETCH = 2000;

/** The most neighbours the ingestion lookup returns. */
export const MAX_DEDUPE_NEIGHBOURS = 10;

/**
 * Asks `fetch` for rows with a growing limit until `keep` retains enough of them or the source
 * has nothing more to give. The search functions have no workspace argument, so rows of other
 * workspaces use up part of the limit and the loop makes up for them.
 */
export async function widenUntil<Raw, Kept>(input: {
  readonly limit: number;
  readonly fetch: (fetchLimit: number) => Promise<readonly Raw[]>;
  readonly keep: (rows: readonly Raw[]) => Promise<readonly Kept[]>;
}): Promise<readonly Kept[]> {
  let kept: readonly Kept[] = [];
  let previousCount = -1;
  for (const factor of WIDENING_FACTORS) {
    const fetchLimit = Math.min(input.limit * factor, MAX_SEARCH_FETCH);
    const rows = await input.fetch(fetchLimit);
    kept = await input.keep(rows);
    const exhausted = rows.length < fetchLimit || rows.length === previousCount;
    if (kept.length >= input.limit || exhausted || fetchLimit >= MAX_SEARCH_FETCH) {
      break;
    }
    previousCount = rows.length;
  }
  return kept.slice(0, input.limit);
}

export type StatementMatch = {
  readonly unitId: string;
  readonly revisionId: string;
  readonly rev: number;
  readonly lexicalRank: number;
  readonly trigramSimilarity: number;
  readonly score: number;
};

/** Full-text and trigram matches of the newest visible revisions, best first. */
export async function searchStatements(
  db: Transaction<Database>,
  input: {
    readonly watermark: number;
    readonly asOf: string;
    readonly query: string;
    readonly ceiling: ServedCeiling;
    readonly limit: number;
  },
): Promise<readonly StatementMatch[]> {
  const result = await sql<{
    unit_id: string;
    revision_id: string;
    rev: number;
    lexical_rank: number;
    trigram_similarity: number;
  }>`
    SELECT unit_id, revision_id, rev, lexical_rank, trigram_similarity
    FROM brain.search_visible_revisions(
      ${input.watermark}::bigint,
      ${input.asOf}::timestamptz,
      ${input.query},
      ${input.ceiling},
      ${input.limit}::int
    )
  `.execute(db);
  return result.rows.map((row) => ({
    unitId: row.unit_id,
    revisionId: row.revision_id,
    rev: row.rev,
    lexicalRank: row.lexical_rank,
    trigramSimilarity: row.trigram_similarity,
    score: Math.max(row.lexical_rank, row.trigram_similarity),
  }));
}

export type EmbeddingMatch = {
  readonly unitId: string;
  readonly revisionId: string;
  readonly rev: number;
  readonly distance: number;
};

/** Text form of a vector as pgvector reads it. */
export function vectorLiteral(vector: ArrayLike<number>): Result<string> {
  const parts: string[] = [];
  for (let index = 0; index < vector.length; index += 1) {
    const component = vector[index];
    if (component === undefined || !Number.isFinite(component)) {
      return err(appError('validation_failed', 'embedding contains a non-finite component'));
    }
    parts.push(String(component));
  }
  if (parts.length === 0) {
    return err(appError('validation_failed', 'embedding has no components'));
  }
  return ok(`[${parts.join(',')}]`);
}

/** Nearest visible revisions of one embedding model, closest first. */
export async function searchEmbeddings(
  db: Transaction<Database>,
  input: {
    readonly watermark: number;
    readonly asOf: string;
    readonly model: string;
    readonly vector: string;
    readonly ceiling: ServedCeiling;
    readonly limit: number;
  },
): Promise<readonly EmbeddingMatch[]> {
  const result = await sql<{
    unit_id: string;
    revision_id: string;
    rev: number;
    distance: number;
  }>`
    SELECT unit_id, revision_id, rev, distance
    FROM brain.search_visible_embeddings(
      ${input.watermark}::bigint,
      ${input.asOf}::timestamptz,
      ${input.model},
      ${input.vector}::public.vector,
      ${input.ceiling},
      ${input.limit}::int
    )
  `.execute(db);
  return result.rows.map((row) => ({
    unitId: row.unit_id,
    revisionId: row.revision_id,
    rev: row.rev,
    distance: row.distance,
  }));
}

export type KeyMatch = { readonly unitId: string; readonly score: number };

/** The statement of a unit key lookup, kept apart so a test can ask the planner about it. */
export function keyMatchQuery(input: {
  readonly workspaceId: string;
  readonly query: string;
  readonly ceiling: ServedCeiling;
  readonly limit: number;
}): RawBuilder<{ unit_id: string; score: number }> {
  const classifications = [...classificationsUpTo(input.ceiling)];
  return sql<{ unit_id: string; score: number }>`
    SELECT u.id AS unit_id, similarity(u.key, ${input.query})::float8 AS score
    FROM brain.knowledge_unit u
    WHERE u.workspace_id = ${input.workspaceId}::uuid
      AND u.effective_classification = ANY (${classifications}::text[])
      AND u.key % ${input.query}
      AND similarity(u.key, ${input.query}) >= ${TRIGRAM_MIN_SIMILARITY}
    ORDER BY score DESC, u.id
    LIMIT ${input.limit}::int
  `;
}

/** Units of the workspace whose key resembles the query, best first. */
export async function matchUnitKeys(
  db: Transaction<Database>,
  input: {
    readonly workspaceId: string;
    readonly query: string;
    readonly ceiling: ServedCeiling;
    readonly limit: number;
  },
): Promise<readonly KeyMatch[]> {
  const result = await keyMatchQuery(input).execute(db);
  return result.rows.map((row) => ({ unitId: row.unit_id, score: row.score }));
}

/** The ids among `unitIds` that belong to the workspace, in the order given. */
export async function unitsInWorkspace(
  db: Transaction<Database>,
  workspaceId: string,
  unitIds: readonly string[],
): Promise<readonly string[]> {
  if (unitIds.length === 0) {
    return [];
  }
  const ids = [...unitIds];
  const result = await sql<{ id: string }>`
    SELECT id FROM brain.knowledge_unit
    WHERE id = ANY (${ids}::uuid[]) AND workspace_id = ${workspaceId}::uuid
  `.execute(db);
  const owned = new Set(result.rows.map((row) => row.id));
  return unitIds.filter((id) => owned.has(id));
}

const UnitAnchorSchema = Type.Object({ path: Type.String(), blobSha: Type.String() });

const ScoreTraceSchema = Type.Object({
  ranks: Type.Object({
    lexical: Type.Union([Type.Number(), Type.Null()]),
    structural: Type.Union([Type.Number(), Type.Null()]),
    vector: Type.Union([Type.Number(), Type.Null()]),
  }),
  fusedScore: Type.Number(),
  rerankScore: Type.Union([Type.Number(), Type.Null()]),
  hopPath: Type.Array(Type.String()),
  filtersPassed: Type.Array(Type.String()),
  activityFactor: Type.Number(),
  anchoredCommitCount28d: Type.Number(),
  confidenceMethod: Type.Union([
    Type.Literal('calibrated-band'),
    Type.Literal('owner'),
    Type.Literal('outcome'),
  ]),
  calibrationVersion: Type.Number(),
  originBrain: Type.String(),
});

const CachedHitSchema = Type.Object({
  unitId: Type.String(),
  unitKey: Type.String(),
  rev: Type.Integer(),
  confidence: Type.String(),
  machineOnly: Type.Boolean(),
  disputed: Type.Boolean(),
  stale: Type.Boolean(),
  contradictsLabel: Type.Boolean(),
  statement: Type.String(),
  concepts: Type.Array(Type.String()),
  successor: Type.Union([
    Type.Object({ key: Type.String(), revision: Type.Integer() }),
    Type.Null(),
  ]),
  originBrain: Type.Union([Type.String(), Type.Null()]),
  anchors: Type.Array(UnitAnchorSchema),
  scoreTrace: ScoreTraceSchema,
});

const CachedHitsSchema = Type.Array(CachedHitSchema);

type ParsedScope =
  | { readonly kind: 'all' }
  | { readonly kind: 'workspace'; readonly workspaceId: string }
  | { readonly kind: 'scope'; readonly workspaceId: string; readonly key: string };

function parseScope(scope: string): Result<ParsedScope> {
  if (scope === '*') {
    return ok({ kind: 'all' });
  }
  const separator = scope.indexOf(':');
  const workspaceId = separator < 0 ? '' : scope.slice(0, separator);
  const rest = separator < 0 ? '' : scope.slice(separator + 1);
  if (!isUuid(workspaceId) || rest.length === 0) {
    return err(appError('validation_failed', 'a cache scope is "*" or "<workspace id>:<scope>"'));
  }
  return rest === '*'
    ? ok({ kind: 'workspace', workspaceId })
    : ok({ kind: 'scope', workspaceId, key: scope });
}

function wholeWorkspaceScope(workspaceId: string): string {
  return `${workspaceId}:*`;
}

function nonNegativeInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

/**
 * Retrieval cache on `public.retrieval_cache`, used on the application pool only: the read role has
 * no grant on the table. An entry is served only while its visibility epoch is the
 * current one, so a policy change never lets an older answer through.
 */
export class PgRetrievalCache implements RetrievalCache {
  async get(tx: Tx, keyHash: string): Promise<Result<CachedRetrieval | null>> {
    if (keyHash.length === 0) {
      return err(appError('validation_failed', 'cache key is required'));
    }
    try {
      const result = await sql<{
        key_hash: string;
        workspace_id: string;
        watermark: string;
        epoch: string;
        scopes: string[];
        hits: unknown;
        created_at: Date;
      }>`
        SELECT key_hash, workspace_id, watermark, epoch, scopes, hits, created_at
        FROM public.retrieval_cache
        WHERE key_hash = ${keyHash} AND epoch = brain.current_epoch()
      `.execute(txOf(tx));
      const row = result.rows[0];
      if (row === undefined) {
        return ok(null);
      }
      const hits = decodeStored(CachedHitsSchema, row.hits, 'cached retrieval hits');
      if (!hits.ok) {
        return hits;
      }
      const watermark = Number(row.watermark);
      const epoch = Number(row.epoch);
      if (!nonNegativeInteger(watermark) || !nonNegativeInteger(epoch)) {
        return err(appError('schema_mismatch', 'cached retrieval has an unreadable watermark'));
      }
      const cachedHits: readonly CachedHit[] = hits.value;
      return ok({
        keyHash: row.key_hash,
        workspaceId: row.workspace_id,
        scopes: row.scopes,
        watermark,
        epoch,
        hits: cachedHits,
        cachedAt: isoOf(row.created_at),
      });
    } catch (error) {
      return errOf(error);
    }
  }

  async put(tx: Tx, entry: CachedRetrieval): Promise<Result<void>> {
    const workspace = requireWorkspace(entry.workspaceId);
    if (!workspace.ok) {
      return workspace;
    }
    if (entry.keyHash.length === 0) {
      return err(appError('validation_failed', 'cache key is required'));
    }
    if (!nonNegativeInteger(entry.watermark) || !nonNegativeInteger(entry.epoch)) {
      return err(appError('validation_failed', 'cache watermark and epoch must be whole numbers'));
    }
    const wholeWorkspace = wholeWorkspaceScope(entry.workspaceId);
    const ownScope = (scope: string): boolean =>
      scope === wholeWorkspace || scope.startsWith(`${entry.workspaceId}:`);
    if (entry.scopes.length === 0 || !entry.scopes.every(ownScope)) {
      return err(
        appError('validation_failed', 'cache scopes must be qualified by the entry workspace'),
      );
    }
    if (!entry.hits.every((hit) => isUuid(hit.unitId))) {
      return err(appError('validation_failed', 'cached hits must name units by id'));
    }
    const hits = jsonbOf<Json>(entry.hits);
    if (!hits.ok) {
      return hits;
    }
    const resultIds = entry.hits.map((hit) => hit.unitId);
    const scopes = [...new Set(entry.scopes)];
    try {
      await txOf(tx)
        .insertInto('public.retrieval_cache')
        .values({
          key_hash: entry.keyHash,
          workspace_id: entry.workspaceId,
          watermark: String(entry.watermark),
          epoch: entry.epoch,
          scopes,
          hits: hits.value,
          result_ids: resultIds,
          created_at: entry.cachedAt,
        })
        .onConflict((conflict) =>
          conflict.column('key_hash').doUpdateSet({
            workspace_id: entry.workspaceId,
            watermark: String(entry.watermark),
            epoch: entry.epoch,
            scopes,
            hits: hits.value,
            result_ids: resultIds,
            created_at: entry.cachedAt,
          }),
        )
        .execute();
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  async invalidateScopes(tx: Tx, scopes: readonly string[]): Promise<Result<number>> {
    const parsedScopes: ParsedScope[] = [];
    for (const scope of scopes) {
      const parsed = parseScope(scope);
      if (!parsed.ok) {
        return parsed;
      }
      parsedScopes.push(parsed.value);
    }
    const workspaces = new Set<string>();
    const overlapping = new Set<string>();
    for (const scope of parsedScopes) {
      switch (scope.kind) {
        case 'all':
          return this.deleteWhere(tx, sql<unknown>`TRUE`);
        case 'workspace':
          workspaces.add(scope.workspaceId);
          break;
        case 'scope':
          overlapping.add(scope.key);
          overlapping.add(wholeWorkspaceScope(scope.workspaceId));
          break;
        default:
          return assertNever(scope);
      }
    }
    if (workspaces.size === 0 && overlapping.size === 0) {
      return ok(0);
    }
    const workspaceIds = [...workspaces];
    const overlap = [...overlapping];
    return this.deleteWhere(
      tx,
      sql<unknown>`c.workspace_id = ANY (${workspaceIds}::uuid[]) OR c.scopes && ${overlap}::text[]`,
    );
  }

  private async deleteWhere(tx: Tx, condition: RawBuilder<unknown>): Promise<Result<number>> {
    try {
      const result = await sql`
        DELETE FROM public.retrieval_cache c WHERE ${condition}
      `.execute(txOf(tx));
      return ok(Number(result.numAffectedRows ?? 0));
    } catch (error) {
      return errOf(error);
    }
  }
}

/** What the ingestion lookup needs to know about its workspace and the time of the search. */
export type DedupeSettings = {
  readonly workspaceId: string;
  readonly clock: Clock;
};

const DEDUPE_CEILING: ServedCeiling = 'confidential';

/**
 * Finds the published units a new candidate may duplicate: the unit with the same key, then the
 * units whose statement matches by full text or trigram similarity. At most ten come back, each
 * with its statement and the origin keys of the sources it cites.
 */
export class PgIngestDedupeLookup implements IngestDedupeLookup {
  private readonly settings: DedupeSettings;

  constructor(settings: DedupeSettings) {
    this.settings = settings;
  }

  async neighbours(
    tx: Tx,
    candidate: {
      readonly key: string;
      readonly statement: string;
      readonly anchors: readonly string[];
    },
  ): Promise<Result<readonly NeighbourUnit[]>> {
    const workspace = requireWorkspace(this.settings.workspaceId);
    if (!workspace.ok) {
      return workspace;
    }
    const key = candidate.key.trim();
    const statement = candidate.statement.trim();
    if (key.length === 0 && statement.length === 0) {
      return ok([]);
    }
    const workspaceId = this.settings.workspaceId;
    try {
      const db = txOf(tx);
      const mark = await sql<{ watermark: string }>`
        SELECT brain.current_watermark()::text AS watermark
      `.execute(db);
      const watermark = Number(mark.rows[0]?.watermark ?? '0');
      const asOf = this.settings.clock.now().toISOString();

      const ordered: string[] = [];
      const seen = new Set<string>();
      const remember = (unitId: string): void => {
        if (!seen.has(unitId)) {
          seen.add(unitId);
          ordered.push(unitId);
        }
      };
      if (key.length > 0) {
        const sameKey = await sql<{ id: string }>`
          SELECT id FROM brain.knowledge_unit
          WHERE workspace_id = ${workspaceId}::uuid AND key = ${key}
        `.execute(db);
        for (const row of sameKey.rows) {
          remember(row.id);
        }
      }
      if (statement.length > 0) {
        const matched = await widenUntil({
          limit: MAX_DEDUPE_NEIGHBOURS,
          fetch: (fetchLimit) =>
            searchStatements(db, {
              watermark,
              asOf,
              query: statement,
              ceiling: DEDUPE_CEILING,
              limit: fetchLimit,
            }),
          keep: async (rows) => {
            const owned = new Set(
              await unitsInWorkspace(
                db,
                workspaceId,
                rows.map((row) => row.unitId),
              ),
            );
            return rows.filter((row) => owned.has(row.unitId));
          },
        });
        for (const match of matched) {
          remember(match.unitId);
        }
      }
      if (ordered.length === 0) {
        return ok([]);
      }

      const states = await visibleStates(db, ordered, watermark);
      const served = await servedRevisions(db, {
        watermark,
        ceiling: DEDUPE_CEILING,
        unitIds: ordered,
        states,
      });
      const keys = await sql<{ id: string; key: string }>`
        SELECT id, key FROM brain.knowledge_unit WHERE id = ANY (${ordered}::uuid[])
      `.execute(db);
      const keyOf = new Map(keys.rows.map((row) => [row.id, row.key]));
      const origins = await originKeysOf(
        db,
        watermark,
        ordered,
        [...served.values()].map((row) => row.id),
      );

      const neighbours: NeighbourUnit[] = [];
      for (const unitId of ordered) {
        const revision = served.get(unitId);
        const unitKey = keyOf.get(unitId);
        const state = states.get(unitId);
        if (
          revision === undefined ||
          unitKey === undefined ||
          state === undefined ||
          state.unit_status !== 'accepted'
        ) {
          continue;
        }
        neighbours.push({
          unitId,
          unitKey,
          revisionId: revision.id,
          rev: revision.rev,
          statement: revision.statement,
          originKeys: origins.get(revision.id) ?? [],
        });
        if (neighbours.length >= MAX_DEDUPE_NEIGHBOURS) {
          break;
        }
      }
      return ok(neighbours);
    } catch (error) {
      return errOf(error);
    }
  }
}

/** Origin keys of the sources each listed revision cites, sorted and without repeats. */
async function originKeysOf(
  db: Transaction<Database>,
  watermark: number,
  unitIds: readonly string[],
  revisionIds: readonly string[],
): Promise<ReadonlyMap<string, readonly string[]>> {
  if (revisionIds.length === 0) {
    return new Map();
  }
  const units = [...unitIds];
  const revisions = [...revisionIds];
  const result = await sql<{ revision_id: string; origin_key: string }>`
    SELECT DISTINCT e.revision_id, s.origin_key
    FROM brain.read_visible_evidence(${watermark}::bigint, ${units}::uuid[], ${DEDUPE_CEILING}) e
    JOIN work.source s ON s.id = e.source_id
    WHERE e.revision_id = ANY (${revisions}::uuid[])
    ORDER BY e.revision_id, s.origin_key
  `.execute(db);
  const byRevision = new Map<string, string[]>();
  for (const row of result.rows) {
    const keys = byRevision.get(row.revision_id) ?? [];
    keys.push(row.origin_key);
    byRevision.set(row.revision_id, keys);
  }
  return byRevision;
}
