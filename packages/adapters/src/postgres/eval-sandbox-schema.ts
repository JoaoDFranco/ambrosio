// SPDX-License-Identifier: Apache-2.0
/**
 * The evaluation pool's unit of work and the per-run sandbox schema.
 *
 * Only {@link PgEvalUnitOfWork} turns a transaction into an eval transaction, and only for a
 * connection that holds the eval role, so no other pool can reach the `eval` schema. A run reads
 * the brain through a sandbox: a schema named `eval_run_<32 hex characters>` that holds a replay of
 * the brain as of one instant, built by the sandbox functions of the database. Schema names are
 * checked against that exact shape before they reach a statement, and a directory is removed only
 * when it is the one this manager derives from the run id.
 */

import { join } from 'node:path';

import type { Tx } from '@ambrosio/app-kit';
import type { EvalSandboxPort, EvalTx, EvalUnitOfWork, SandboxHandle } from '@ambrosio/app-eval';
import type {
  EmbedBatcher,
  HardFilters,
  IndexCandidate,
  IndexUnit,
  RelationEdge,
  RetrievalIndex,
  ShapedRetrievalQuery,
  UnitPolicyState,
} from '@ambrosio/app-knowledge';
import {
  RELATION_KINDS,
  passesHardFilters,
  type ChangeRecord,
  type Classification,
  type FilterableUnit,
  type RelationKind,
} from '@ambrosio/domain-knowledge';
import { appError, err, invariant, ok, type Iso8601, type Result } from '@ambrosio/kernel';
import { sql, type Kysely, type RawBuilder, type Transaction } from 'kysely';

import type { Database } from './db-types.js';
import {
  CLASSIFICATION_ORDER,
  classificationsUpTo,
  isUuid,
  servedCeilingOf,
} from './repositories/knowledge-rows.js';
import { vectorLiteral } from './repositories/knowledge-search.js';
import { errOf, isoOf, throwFailure } from './repositories/repository-support.js';
import { PgUnitOfWork, txOf } from './unit-of-work.js';

const SCHEMA_PREFIX = 'eval_run_';
const RUN_HEX_PATTERN = /^[a-f0-9]{32}$/;
const SCHEMA_PATTERN = /^eval_run_[a-f0-9]{32}$/;
const RUN_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SANDBOX_BRAIN_SCOPE_FALLBACK = 'personal';
const DEFAULT_CONFIDENCE_METHOD: IndexUnit['confidenceMethod'] = 'calibrated-band';
const DEFAULT_CALIBRATION_VERSION = 1;
const DEFAULT_ACTIVITY_FACTOR = 1;
const MAX_CANDIDATES = 2000;
const CORPUS_DIRECTORY = 'corpus';

/**
 * Unit of work of the eval pool. The first transaction proves that the connection holds the eval
 * role: `pg_has_role(current_user, ..., 'usage')` is true for a login that inherits the group role
 * and false for the owner, whose membership only allows `SET ROLE`.
 */
export class PgEvalUnitOfWork implements EvalUnitOfWork {
  private readonly inner: PgUnitOfWork;
  private verified = false;

  /** `evalDb` must be the eval pool of the role pool registry and nothing else. */
  constructor(evalDb: Kysely<Database>) {
    this.inner = new PgUnitOfWork(evalDb);
  }

  async run<T>(fn: (tx: EvalTx) => Promise<T>): Promise<T> {
    return this.inner.run(async (tx) => {
      await this.requireEvalSession(tx);
      return fn(tx as EvalTx);
    });
  }

  private async requireEvalSession(tx: Tx): Promise<void> {
    if (this.verified) {
      return;
    }
    const result = await sql<{ holds_role: boolean }>`
      SELECT pg_has_role(current_user, 'ambrosio_eval', 'usage') AS holds_role
    `.execute(txOf(tx));
    if (result.rows[0]?.holds_role !== true) {
      throwFailure(
        'forbidden',
        'the eval unit of work needs a connection that holds the eval role',
      );
    }
    this.verified = true;
  }
}

/** Filesystem operations the sandbox manager needs; the container supplies the real ones. */
export type SandboxFileSystem = {
  /** Creates the directory and any missing parents with mode 0700; an existing directory is accepted. */
  mkdir0700(path: string): Promise<void>;
  /** Replaces the file as a whole: readers never see a partial write. */
  writeFileAtomic(path: string, text: string): Promise<void>;
  /** Removes the directory and everything below it; a missing directory is accepted. */
  removeTree(path: string): Promise<void>;
};

function runHexOf(runId: string): string | null {
  return RUN_ID_PATTERN.test(runId) ? runId.toLowerCase().replaceAll('-', '') : null;
}

function handleProblem(handle: SandboxHandle): string | null {
  if (!RUN_HEX_PATTERN.test(handle.runHex)) {
    return 'the sandbox run id must be 32 lowercase hexadecimal characters';
  }
  if (handle.schema !== `${SCHEMA_PREFIX}${handle.runHex}` || !SCHEMA_PATTERN.test(handle.schema)) {
    return 'the sandbox schema does not match its run id';
  }
  return null;
}

function checkInstant(value: string, what: string): Result<void> {
  return Number.isNaN(Date.parse(value))
    ? err(appError('validation_failed', `${what} must be a valid timestamp`))
    : ok(undefined);
}

type SandboxTables = {
  readonly revision: RawBuilder<unknown>;
  readonly evidence: RawBuilder<unknown>;
  readonly relation: RawBuilder<unknown>;
  readonly source: RawBuilder<unknown>;
  readonly embedding: RawBuilder<unknown>;
};

function tablesOf(schema: string): SandboxTables {
  return {
    revision: sql.id(schema, 'revision'),
    evidence: sql.id(schema, 'evidence'),
    relation: sql.id(schema, 'relation'),
    source: sql.id(schema, 'source'),
    embedding: sql.id(schema, 'embedding'),
  };
}

type CorpusRow = {
  revision_id: string;
  unit_key: string;
  statement: string;
  visible_from: Date | string;
  visible_until: Date | string | null;
  work_item_id: string | null;
};

/** Creates, fills and drops the per-run sandbox schema and its scratch directory. */
export class PgEvalSandboxSchemaManager implements EvalSandboxPort {
  private readonly fs: SandboxFileSystem;
  private readonly scratchRoot: string;

  /** `scratchRoot` is `<workspaceRoot>/eval/scratch`; the evalDb argument is the eval pool. */
  constructor(_evalDb: Kysely<Database>, fs: SandboxFileSystem, scratchRoot: string) {
    this.fs = fs;
    this.scratchRoot = scratchRoot;
  }

  async create(tx: EvalTx, runId: string): Promise<Result<SandboxHandle>> {
    const runHex = runHexOf(runId);
    if (runHex === null) {
      return err(appError('validation_failed', 'a sandbox run id must be a uuid'));
    }
    const handle: SandboxHandle = {
      runId,
      runHex,
      schema: `${SCHEMA_PREFIX}${runHex}`,
      scratchDir: join(this.scratchRoot, runHex),
    };
    try {
      await this.fs.mkdir0700(handle.scratchDir);
      const db = txOf(tx);
      await sql`SELECT eval.create_run_schema(${runHex})`.execute(db);
      const tables = tablesOf(handle.schema);
      await sql`
        CREATE TABLE ${tables.revision} (
          revision_id uuid PRIMARY KEY,
          unit_id uuid NOT NULL,
          unit_key text NOT NULL,
          statement text NOT NULL,
          search_tsv tsvector NOT NULL,
          effective_classification text NOT NULL,
          visible_from timestamptz NOT NULL,
          visible_until timestamptz,
          work_item_id uuid
        )
      `.execute(db);
      await sql`
        CREATE INDEX revision_search_tsv_idx ON ${tables.revision} USING gin (search_tsv)
      `.execute(db);
      await sql`
        CREATE TABLE ${tables.evidence} (
          id uuid PRIMARY KEY,
          revision_id uuid NOT NULL,
          source_id uuid NOT NULL,
          quote text,
          classification text NOT NULL,
          withdrawn_at timestamptz
        )
      `.execute(db);
      await sql`
        CREATE TABLE ${tables.relation} (
          from_unit_id uuid NOT NULL,
          to_unit_id uuid NOT NULL,
          relation_type text NOT NULL,
          visible_from timestamptz NOT NULL,
          visible_until timestamptz
        )
      `.execute(db);
      await sql`
        CREATE TABLE ${tables.source} (
          id uuid PRIMARY KEY,
          kind text NOT NULL,
          origin_key text,
          classification text NOT NULL
        )
      `.execute(db);
      await sql`
        CREATE TABLE ${tables.embedding} (
          revision_id uuid NOT NULL,
          model_version text NOT NULL,
          embedding public.vector NOT NULL,
          PRIMARY KEY (revision_id, model_version)
        )
      `.execute(db);
      return ok(handle);
    } catch (error) {
      return errOf(error);
    }
  }

  async replay(
    tx: EvalTx,
    h: SandboxHandle,
    maxAsOf: Iso8601,
    ceiling: Classification,
  ): Promise<Result<{ revisions: number }>> {
    const ownHandle = this.checkOwnHandle(h);
    if (!ownHandle.ok) {
      return ownHandle;
    }
    const instant = checkInstant(maxAsOf, 'the replay instant');
    if (!instant.ok) {
      return instant;
    }
    if (!CLASSIFICATION_ORDER.includes(ceiling)) {
      return err(appError('validation_failed', 'the replay ceiling is not a classification'));
    }
    try {
      const db = txOf(tx);
      const tables = tablesOf(h.schema);
      await sql`
        TRUNCATE ${tables.revision}, ${tables.evidence}, ${tables.relation}, ${tables.source}, ${tables.embedding}
      `.execute(db);
      const revisions = await sql`
        INSERT INTO ${tables.revision} (
          revision_id, unit_id, unit_key, statement, search_tsv, effective_classification,
          visible_from, visible_until, work_item_id
        )
        SELECT r.revision_id, r.unit_id, r.unit_key, r.statement, r.search_tsv,
               r.effective_classification, r.visible_from, r.visible_until, r.work_item_id
        FROM eval.replay_revisions(${maxAsOf}::timestamptz, ${ceiling}) r
      `.execute(db);
      await sql`
        INSERT INTO ${tables.evidence} (id, revision_id, source_id, quote, classification, withdrawn_at)
        SELECT e.id, e.revision_id, e.source_id, e.quote, e.classification, e.withdrawn_at
        FROM eval.replay_evidence(${maxAsOf}::timestamptz, ${ceiling}) e
      `.execute(db);
      await sql`
        INSERT INTO ${tables.relation} (
          from_unit_id, to_unit_id, relation_type, visible_from, visible_until
        )
        SELECT r.from_unit_id, r.to_unit_id, r.relation_type, r.visible_from, r.visible_until
        FROM eval.replay_relations(${maxAsOf}::timestamptz, ${ceiling}) r
      `.execute(db);
      await sql`
        INSERT INTO ${tables.source} (id, kind, origin_key, classification)
        SELECT s.id, s.kind, s.origin_key, s.classification
        FROM eval.replay_sources(${maxAsOf}::timestamptz, ${ceiling}) s
      `.execute(db);
      await sql`
        INSERT INTO ${tables.embedding} (revision_id, model_version, embedding)
        SELECT m.revision_id, m.model_version, m.embedding
        FROM eval.replay_embeddings(${maxAsOf}::timestamptz, ${ceiling}) m
      `.execute(db);
      await this.writeCorpus(db, tables, h);
      return ok({ revisions: Number(revisions.numAffectedRows ?? 0) });
    } catch (error) {
      return errOf(error);
    }
  }

  async drop(tx: EvalTx, h: SandboxHandle): Promise<Result<void>> {
    const ownHandle = this.checkOwnHandle(h);
    if (!ownHandle.ok) {
      return ownHandle;
    }
    try {
      await this.dropRun(txOf(tx), h.runHex);
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  async sweepOrphans(tx: EvalTx): Promise<Result<{ dropped: number }>> {
    try {
      const db = txOf(tx);
      const orphans = await sql<{ run_hex: string }>`
        SELECT substr(n.nspname, 10) AS run_hex
        FROM pg_catalog.pg_namespace n
        WHERE n.nspname ~ '^eval_run_[a-f0-9]{32}$'
          AND NOT EXISTS (
            SELECT 1
            FROM eval.run r
            WHERE r.status = 'running'
              AND replace(r.id::text, '-', '') = substr(n.nspname, 10)
          )
        ORDER BY n.nspname
      `.execute(db);
      for (const orphan of orphans.rows) {
        await this.dropRun(db, orphan.run_hex);
      }
      return ok({ dropped: orphans.rows.length });
    } catch (error) {
      return errOf(error);
    }
  }

  private checkOwnHandle(h: SandboxHandle): Result<void> {
    const problem = handleProblem(h);
    if (problem !== null) {
      return err(appError('validation_failed', problem));
    }
    if (h.scratchDir !== join(this.scratchRoot, h.runHex)) {
      return err(
        appError('validation_failed', 'the scratch directory is not the one of this sandbox'),
      );
    }
    return ok(undefined);
  }

  private async dropRun(db: Transaction<Database>, runHex: string): Promise<void> {
    await sql`SELECT eval.drop_run_schema(${runHex})`.execute(db);
    await this.fs.removeTree(join(this.scratchRoot, runHex));
  }

  private async writeCorpus(
    db: Transaction<Database>,
    tables: SandboxTables,
    h: SandboxHandle,
  ): Promise<void> {
    const rows = await sql<CorpusRow>`
      SELECT r.revision_id, r.unit_key, r.statement, r.visible_from, r.visible_until, r.work_item_id
      FROM ${tables.revision} r
      ORDER BY r.unit_key, r.visible_from, r.revision_id
    `.execute(db);
    const corpusDir = join(h.scratchDir, CORPUS_DIRECTORY);
    await this.fs.mkdir0700(corpusDir);
    const index: {
      revisionId: string;
      unitKey: string;
      visibleFrom: Iso8601;
      visibleUntil: Iso8601 | null;
      workItemId: string | null;
    }[] = [];
    for (const row of rows.rows) {
      await this.fs.writeFileAtomic(join(corpusDir, `${row.revision_id}.md`), row.statement);
      index.push({
        revisionId: row.revision_id,
        unitKey: row.unit_key,
        visibleFrom: isoOf(row.visible_from),
        visibleUntil: row.visible_until === null ? null : isoOf(row.visible_until),
        workItemId: row.work_item_id,
      });
    }
    await this.fs.writeFileAtomic(join(corpusDir, 'index.json'), `${JSON.stringify(index)}\n`);
  }
}

/** What one question may see of the sandbox. */
export type SandboxQuestion = { readonly asOf: Iso8601; readonly workItemId: string | null };

/** The semantic channel needs an embedding provider and the profile it embeds with. */
export type SandboxCandidatesOptions = {
  readonly embedder?: EmbedBatcher;
  readonly modelProfile?: string;
};

type SandboxUnitRow = {
  revision_id: string;
  unit_id: string;
  unit_key: string;
  statement: string;
  effective_classification: string;
  ordinal: number;
  workspace_id: string;
  brain_scope: string;
  confidence: string;
  unit_scope: unknown;
  score: number;
};

function conceptsOf(scope: unknown): readonly string[] {
  if (typeof scope !== 'object' || scope === null || Array.isArray(scope)) {
    return [];
  }
  const concepts = (scope as { concepts?: unknown }).concepts;
  return Array.isArray(concepts)
    ? concepts.filter((item): item is string => typeof item === 'string')
    : [];
}

function isRelationKind(value: string): value is RelationKind {
  return (RELATION_KINDS as readonly string[]).includes(value);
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

function uniqueNonEmpty(values: readonly string[]): readonly string[] {
  return [...new Set(values.map((value) => value.trim()).filter((value) => value.length > 0))];
}

function checkQuery(q: ShapedRetrievalQuery): Result<number> {
  if (!isUuid(q.filters.workspaceId)) {
    return err(appError('validation_failed', 'workspaceId must be a UUID'));
  }
  if (!Number.isInteger(q.limit) || q.limit < 1) {
    return err(appError('validation_failed', 'limit must be a positive whole number'));
  }
  return ok(Math.min(q.limit, MAX_CANDIDATES));
}

function raise(
  best: Map<string, { unit: IndexUnit; score: number }>,
  unit: IndexUnit,
  score: number,
): void {
  const known = best.get(unit.unitId);
  if (known === undefined || score > known.score) {
    best.set(unit.unitId, { unit, score });
  }
}

function ranked(
  best: ReadonlyMap<string, { unit: IndexUnit; score: number }>,
): readonly IndexUnit[] {
  return [...best.values()]
    .sort((left, right) =>
      right.score !== left.score
        ? right.score - left.score
        : left.unit.unitId < right.unit.unitId
          ? -1
          : left.unit.unitId > right.unit.unitId
            ? 1
            : 0,
    )
    .map((entry) => entry.unit);
}

/**
 * Retrieval over one run's sandbox. Every query carries the question's predicates before its
 * limit: a revision is visible when its window holds the question's instant, and a revision
 * written by a run of the question's own work item is never shown. A revision that cites live
 * evidence above the query's ceiling is not served either. Hard filters of the query (workspace,
 * ceiling) are applied in the statement as well.
 */
export class PgSandboxCandidatesRepository implements RetrievalIndex {
  private readonly tables: SandboxTables;
  private readonly asOf: Iso8601;
  private readonly workItemId: string | null;
  private readonly embedder: EmbedBatcher | null;
  private readonly modelProfile: string | null;

  constructor(h: SandboxHandle, question: SandboxQuestion, options: SandboxCandidatesOptions = {}) {
    invariant(handleProblem(h) === null, 'the sandbox handle must match its run id');
    invariant(!Number.isNaN(Date.parse(question.asOf)), 'the question instant must be a timestamp');
    invariant(
      question.workItemId === null || isUuid(question.workItemId),
      'the question work item must be a uuid',
    );
    this.tables = tablesOf(h.schema);
    this.asOf = question.asOf;
    this.workItemId = question.workItemId;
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
    const texts = uniqueNonEmpty(q.shaped.lex);
    if (texts.length === 0) {
      return ok([]);
    }
    try {
      const db = txOf(tx);
      const best = new Map<string, { unit: IndexUnit; score: number }>();
      for (const text of texts) {
        const rows = await sql<SandboxUnitRow>`
          SELECT r.revision_id, r.unit_id, r.unit_key, r.statement, r.effective_classification,
                 (
                   SELECT count(*)::int FROM ${this.tables.revision} o
                   WHERE o.unit_id = r.unit_id
                     AND (o.visible_from, o.revision_id) <= (r.visible_from, r.revision_id)
                 ) AS ordinal,
                 u.workspace_id, u.brain_scope, u.confidence, u.scope AS unit_scope,
                 ts_rank_cd(r.search_tsv, websearch_to_tsquery('simple', ${text}))::float8 AS score
          FROM ${this.tables.revision} r
          JOIN brain.knowledge_unit u ON u.id = r.unit_id
          WHERE r.search_tsv @@ websearch_to_tsquery('simple', ${text})
            AND ${this.servedPredicate(q.filters)}
          ORDER BY score DESC, r.unit_key, r.revision_id
          LIMIT ${limit.value}::int
        `.execute(db);
        for (const row of rows.rows) {
          raise(best, this.unitOf(row), row.score);
        }
      }
      return ok(this.surviving(ranked(best), q.filters).slice(0, limit.value));
    } catch (error) {
      return errOf(error);
    }
  }

  async semantic(tx: Tx, q: ShapedRetrievalQuery): Promise<Result<readonly IndexCandidate[]>> {
    const limit = checkQuery(q);
    if (!limit.ok) {
      return limit;
    }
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
      const db = txOf(tx);
      const best = new Map<string, { unit: IndexUnit; score: number }>();
      for (const vector of embedded.value.vectors) {
        const literal = vectorLiteral(vector);
        if (!literal.ok) {
          return literal;
        }
        const rows = await sql<SandboxUnitRow>`
          SELECT r.revision_id, r.unit_id, r.unit_key, r.statement, r.effective_classification,
                 (
                   SELECT count(*)::int FROM ${this.tables.revision} o
                   WHERE o.unit_id = r.unit_id
                     AND (o.visible_from, o.revision_id) <= (r.visible_from, r.revision_id)
                 ) AS ordinal,
                 u.workspace_id, u.brain_scope, u.confidence, u.scope AS unit_scope,
                 (1 - (m.embedding OPERATOR(public.<=>) ${literal.value}::public.vector))::float8 AS score
          FROM ${this.tables.embedding} m
          JOIN ${this.tables.revision} r ON r.revision_id = m.revision_id
          JOIN brain.knowledge_unit u ON u.id = r.unit_id
          WHERE m.model_version = ${embedded.value.modelVersion}
            AND public.vector_dims(m.embedding) = public.vector_dims(${literal.value}::public.vector)
            AND ${this.servedPredicate(q.filters)}
          ORDER BY score DESC, r.unit_key, r.revision_id
          LIMIT ${limit.value}::int
        `.execute(db);
        for (const row of rows.rows) {
          raise(best, this.unitOf(row), row.score);
        }
      }
      return ok(this.surviving(ranked(best), q.filters).slice(0, limit.value));
    } catch (error) {
      return errOf(error);
    }
  }

  async relations(
    tx: Tx,
    seeds: readonly string[],
    filters: HardFilters,
  ): Promise<Result<readonly RelationEdge[]>> {
    const seedIds = [...new Set(seeds.filter(isUuid))];
    if (seedIds.length === 0) {
      return ok([]);
    }
    try {
      const db = txOf(tx);
      const found = await sql<{ from_unit_id: string; to_unit_id: string; relation_type: string }>`
        SELECT rel.from_unit_id, rel.to_unit_id, rel.relation_type
        FROM ${this.tables.relation} rel
        WHERE (rel.from_unit_id = ANY (${seedIds}::uuid[]) OR rel.to_unit_id = ANY (${seedIds}::uuid[]))
          AND rel.visible_from <= ${this.asOf}::timestamptz
          AND (rel.visible_until IS NULL OR rel.visible_until > ${this.asOf}::timestamptz)
        ORDER BY rel.from_unit_id, rel.to_unit_id, rel.relation_type
      `.execute(db);
      const seedSet = new Set(seedIds);
      const oriented: { from: string; to: string; kind: RelationKind }[] = [];
      for (const row of found.rows) {
        if (!isRelationKind(row.relation_type)) {
          continue;
        }
        if (seedSet.has(row.from_unit_id)) {
          oriented.push({ from: row.from_unit_id, to: row.to_unit_id, kind: row.relation_type });
        }
        if (seedSet.has(row.to_unit_id)) {
          oriented.push({ from: row.to_unit_id, to: row.from_unit_id, kind: row.relation_type });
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
        [...edges.values()].sort((left, right) => {
          const leftKey = `${left.from}|${left.to}|${left.kind}`;
          const rightKey = `${right.from}|${right.to}|${right.kind}`;
          return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0;
        }),
      );
    } catch (error) {
      return errOf(error);
    }
  }

  async degrees(tx: Tx, unitIds: readonly string[]): Promise<Result<ReadonlyMap<string, number>>> {
    const ids = [...new Set(unitIds.filter(isUuid))];
    if (ids.length === 0) {
      return ok(new Map());
    }
    try {
      const result = await sql<{ unit_id: string; degree: number }>`
        SELECT d.unit_id, count(*)::int AS degree
        FROM (
          SELECT rel.from_unit_id AS unit_id FROM ${this.tables.relation} rel
          WHERE rel.from_unit_id = ANY (${ids}::uuid[])
            AND rel.visible_from <= ${this.asOf}::timestamptz
            AND (rel.visible_until IS NULL OR rel.visible_until > ${this.asOf}::timestamptz)
          UNION ALL
          SELECT rel.to_unit_id AS unit_id FROM ${this.tables.relation} rel
          WHERE rel.to_unit_id = ANY (${ids}::uuid[])
            AND rel.visible_from <= ${this.asOf}::timestamptz
            AND (rel.visible_until IS NULL OR rel.visible_until > ${this.asOf}::timestamptz)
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

  /** The cache of a sandbox retrieval is a no-op, so the epoch keys nothing. */
  currentEpoch(): Promise<Result<number>> {
    return Promise.resolve(ok(0));
  }

  /** A sandbox is a frozen replay, so it has no watermark of its own. */
  currentWatermark(): Promise<Result<number>> {
    return Promise.resolve(ok(0));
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
      }>`
        SELECT r.unit_id, u.workspace_id, r.effective_classification
        FROM ${this.tables.revision} r
        JOIN brain.knowledge_unit u ON u.id = r.unit_id
        WHERE r.unit_id = ANY (${ids}::uuid[])
          AND r.visible_from <= ${this.asOf}::timestamptz
          AND (r.visible_until IS NULL OR r.visible_until > ${this.asOf}::timestamptz)
          AND (${this.workItemId}::uuid IS NULL OR r.work_item_id IS DISTINCT FROM ${this.workItemId}::uuid)
      `.execute(txOf(tx));
      const states = new Map<string, UnitPolicyState>();
      for (const row of result.rows) {
        states.set(row.unit_id, {
          workspaceId: row.workspace_id,
          classification: row.effective_classification,
          unitStatus: 'accepted',
        });
      }
      return ok(states);
    } catch (error) {
      return errOf(error);
    }
  }

  /** A sandbox holds no changesets, so there is no change feed to report. */
  changesBetween(): Promise<Result<readonly ChangeRecord[]>> {
    return Promise.resolve(ok([]));
  }

  private servedPredicate(filters: HardFilters): RawBuilder<unknown> {
    const classifications = [
      ...classificationsUpTo(servedCeilingOf(filters.classificationCeiling)),
    ];
    const scopes = [...filters.brainScopes];
    return sql`
      r.visible_from <= ${this.asOf}::timestamptz
      AND (r.visible_until IS NULL OR r.visible_until > ${this.asOf}::timestamptz)
      AND (${this.workItemId}::uuid IS NULL OR r.work_item_id IS DISTINCT FROM ${this.workItemId}::uuid)
      AND r.effective_classification = ANY (${classifications}::text[])
      AND NOT EXISTS (
        SELECT 1 FROM ${this.tables.evidence} e
        WHERE e.revision_id = r.revision_id
          AND (e.withdrawn_at IS NULL OR e.withdrawn_at > ${this.asOf}::timestamptz)
          AND NOT (e.classification = ANY (${classifications}::text[]))
      )
      AND (u.workspace_id = ${filters.workspaceId}::uuid OR u.brain_scope = ANY (${scopes}::text[]))
    `;
  }

  private unitOf(row: SandboxUnitRow): IndexUnit {
    return {
      unitId: row.unit_id,
      unitKey: row.unit_key,
      rev: row.ordinal,
      workspaceId: row.workspace_id,
      brainScope: row.brain_scope.length > 0 ? row.brain_scope : SANDBOX_BRAIN_SCOPE_FALLBACK,
      classification: row.effective_classification,
      unitStatus: 'accepted',
      confidence: row.confidence,
      machineOnly: false,
      disputed: row.confidence === 'disputed',
      stale: row.confidence === 'stale',
      flags: [],
      changeset: null,
      validFrom: null,
      validTo: null,
      statement: row.statement,
      concepts: conceptsOf(row.unit_scope),
      successor: null,
      originBrain: null,
      anchors: [],
      activityFactor: DEFAULT_ACTIVITY_FACTOR,
      anchoredCommitCount28d: 0,
      confidenceMethod: DEFAULT_CONFIDENCE_METHOD,
      calibrationVersion: DEFAULT_CALIBRATION_VERSION,
    };
  }

  private surviving(units: readonly IndexUnit[], filters: HardFilters): readonly IndexUnit[] {
    return units.filter((unit) => passesHardFilters(filterableOf(unit), filters));
  }

  private async unitsAt(
    db: Transaction<Database>,
    unitIds: readonly string[],
    filters: HardFilters,
  ): Promise<ReadonlyMap<string, IndexUnit>> {
    const ids = [...new Set(unitIds)];
    if (ids.length === 0) {
      return new Map();
    }
    const rows = await sql<SandboxUnitRow>`
      SELECT r.revision_id, r.unit_id, r.unit_key, r.statement, r.effective_classification,
             (
               SELECT count(*)::int FROM ${this.tables.revision} o
               WHERE o.unit_id = r.unit_id
                 AND (o.visible_from, o.revision_id) <= (r.visible_from, r.revision_id)
             ) AS ordinal,
             u.workspace_id, u.brain_scope, u.confidence, u.scope AS unit_scope,
             0::float8 AS score
      FROM ${this.tables.revision} r
      JOIN brain.knowledge_unit u ON u.id = r.unit_id
      WHERE r.unit_id = ANY (${ids}::uuid[])
        AND ${this.servedPredicate(filters)}
      ORDER BY r.unit_id, r.visible_from DESC, r.revision_id
    `.execute(db);
    const units = new Map<string, IndexUnit>();
    for (const row of rows.rows) {
      if (!units.has(row.unit_id)) {
        units.set(row.unit_id, this.unitOf(row));
      }
    }
    return units;
  }
}
