// SPDX-License-Identifier: Apache-2.0
/**
 * Seeding helpers for the knowledge repository integration tests. Rows are written as the schema
 * owner inside the test transaction, so they roll back with it and never reach other tests.
 */

import type { Tx } from '@ambrosio/app-kit';
import { CompiledQuery, sql, type RawBuilder, type Transaction } from 'kysely';

import type { Database } from '../db-types.js';
import { txOf } from '../unit-of-work.js';

let sequence = 0;

function next(): number {
  sequence += 1;
  return sequence;
}

async function one<Row extends Record<string, unknown>>(
  tx: Tx,
  statement: RawBuilder<Row>,
): Promise<Row> {
  const result = await statement.execute(txOf(tx));
  const row = result.rows[0];
  if (row === undefined) {
    throw new Error('seed statement returned no row');
  }
  return row;
}

export type SeededUnit = {
  readonly id: string;
  readonly key: string;
  readonly workspaceId: string;
};

export async function seedWorkspace(tx: Tx, prefix: string): Promise<string> {
  const row = await one<{ id: string }>(
    tx,
    sql<{ id: string }>`
      INSERT INTO brain.workspace (slug, name)
      VALUES (${`${prefix}-ws-${next()}`}, 'Seeded workspace')
      RETURNING id
    `,
  );
  return row.id;
}

export type SeedUnitOptions = {
  readonly key?: string;
  readonly classification?: string;
  readonly effective?: string;
  readonly flavour?: string;
  readonly scope?: Record<string, unknown>;
  readonly brainScope?: string;
  readonly confidence?: string;
};

export async function seedUnit(
  tx: Tx,
  workspaceId: string,
  options: SeedUnitOptions = {},
): Promise<SeededUnit> {
  const key = options.key ?? `seeded/unit-${next()}`;
  const classification = options.classification ?? 'internal';
  const row = await one<{ id: string }>(
    tx,
    sql<{ id: string }>`
      INSERT INTO brain.knowledge_unit (
        workspace_id, key, flavour, status, confidence, classification, half_life, scope,
        effective_classification, brain_scope
      ) VALUES (
        ${workspaceId}::uuid, ${key}, ${options.flavour ?? 'fact'}, 'accepted',
        ${options.confidence ?? 'inferred'}, ${classification}, 'medium',
        ${JSON.stringify({ domains: [], concepts: [], repos: [], ...options.scope })}::jsonb,
        ${options.effective ?? classification}, ${options.brainScope ?? 'personal'}
      )
      RETURNING id
    `,
  );
  return { id: row.id, key, workspaceId };
}

const SEED_BATCH_HASH = `sha256:${'b'.repeat(64)}`;

export type SeededChangeset = { readonly id: string; readonly watermark: number | null };

/** A changeset that is published (and, when asked, reverted afterwards) with fresh watermarks. */
export async function seedChangeset(
  tx: Tx,
  options: { readonly status?: 'staged' | 'published' | 'reverted' } = {},
): Promise<SeededChangeset> {
  const status = options.status ?? 'published';
  const row = await one<{ id: string; watermark: string | null }>(
    tx,
    sql<{ id: string; watermark: string | null }>`
      INSERT INTO brain.changeset (
        batch_hash, proposal_ids, status, staged_by, gate_verdict, watermark, revert_watermark,
        reverted_at, published_at
      ) VALUES (
        ${SEED_BATCH_HASH}, ARRAY[gen_random_uuid()], ${status}, 'seed',
        CASE WHEN ${status} IN ('published', 'reverted') THEN 'pass' END,
        CASE WHEN ${status} IN ('published', 'reverted') THEN nextval('brain.changeset_watermark_seq') END,
        CASE WHEN ${status} = 'reverted' THEN nextval('brain.changeset_watermark_seq') END,
        CASE WHEN ${status} = 'reverted' THEN now() END,
        CASE WHEN ${status} IN ('published', 'reverted') THEN now() END
      )
      RETURNING id, watermark::text AS watermark
    `,
  );
  return { id: row.id, watermark: row.watermark === null ? null : Number(row.watermark) };
}

export type SeedRevisionOptions = {
  readonly changesetId?: string | null;
  readonly statement?: string;
  readonly unitStatus?: 'accepted' | 'deprecated' | 'superseded';
  readonly supersededBy?: string | null;
  readonly validFrom?: string | null;
  readonly validTo?: string | null;
  readonly validFromPrecision?: 'year' | 'month' | 'day' | 'instant' | null;
  readonly validToPrecision?: 'year' | 'month' | 'day' | 'instant' | null;
  readonly origin?: 'human' | 'machine' | 'mixed';
  readonly humanConfirmed?: boolean;
};

export async function seedRevision(
  tx: Tx,
  unitId: string,
  rev: number,
  options: SeedRevisionOptions = {},
): Promise<string> {
  const origin = options.origin ?? 'human';
  const row = await one<{ id: string }>(
    tx,
    sql<{ id: string }>`
      INSERT INTO brain.ku_revision (
        unit_id, rev, schema_id, body, statement, origin, actor, change_kind, review_status,
        reviewed_by, reviewed_at, changeset_id, unit_status, superseded_by, human_confirmed,
        valid_from, valid_to, valid_from_precision, valid_to_precision
      ) VALUES (
        ${unitId}::uuid, ${rev}, 'ambrosio.ku/fact@1', '{}'::jsonb,
        ${options.statement ?? `statement ${rev}`}, ${origin}, 'seed',
        ${rev === 1 ? 'create' : 'edit'}, 'accepted',
        ${origin === 'human' ? null : 'seed-reviewer'},
        ${origin === 'human' ? null : sql`now()`},
        ${options.changesetId ?? null}::uuid, ${options.unitStatus ?? 'accepted'},
        ${options.supersededBy ?? null}::uuid, ${options.humanConfirmed ?? false},
        ${options.validFrom ?? null}::timestamptz, ${options.validTo ?? null}::timestamptz,
        ${options.validFromPrecision ?? null}, ${options.validToPrecision ?? null}
      )
      RETURNING id
    `,
  );
  return row.id;
}

export type SeededSource = { readonly id: string; readonly originKey: string };

export type SeedSourceOptions = {
  readonly kind?: string;
  readonly authorityClass?: string;
  readonly contentHash?: string;
  readonly originKey?: string;
  readonly capturedAt?: string;
};

export async function seedSource(
  tx: Tx,
  workspaceId: string,
  classification: 'public' | 'internal' | 'confidential' = 'internal',
  options: SeedSourceOptions = {},
): Promise<SeededSource> {
  const n = next();
  const originKey = options.originKey ?? `seed:source-${n}`;
  const row = await one<{ id: string }>(
    tx,
    sql<{ id: string }>`
      INSERT INTO work.source (
        workspace_id, kind, content_hash, origin, classification, captured_at, captured_by,
        origin_key, authority_class
      ) VALUES (
        ${workspaceId}::uuid, ${options.kind ?? 'note'},
        ${options.contentHash ?? `sha256:${String(n).padStart(64, '0')}`}, 'human',
        ${classification}, ${options.capturedAt ?? sql`now()`}, 'seed', ${originKey},
        ${options.authorityClass ?? 'document'}
      )
      RETURNING id
    `,
  );
  return { id: row.id, originKey };
}

/** Records that a source was captured again (or first) under the origin key it was stored with. */
export async function seedSourceCapture(
  tx: Tx,
  input: {
    readonly workspaceId: string;
    readonly sourceId: string;
    readonly kind: string;
    readonly originKey: string;
    readonly capturedAt: string;
  },
): Promise<void> {
  await sql`
    INSERT INTO work.source_capture (workspace_id, source_id, kind, origin_key, captured_at)
    VALUES (
      ${input.workspaceId}::uuid, ${input.sourceId}::uuid, ${input.kind}, ${input.originKey},
      ${input.capturedAt}::timestamptz
    )
  `.execute(txOf(tx));
}

/** A lifecycle event on a source, such as a deletion or a correction. */
export async function seedSourceEvent(
  tx: Tx,
  input: {
    readonly sourceId: string;
    readonly kind: 'deleted' | 'corrected';
  },
): Promise<void> {
  await sql`
    INSERT INTO work.source_event (source_id, source_key, kind, actor, reason)
    VALUES (${input.sourceId}::uuid, ${`seed-key-${next()}`}, ${input.kind}, 'seed', 'seeded event')
  `.execute(txOf(tx));
}

export async function seedEvidence(tx: Tx, revisionId: string, sourceId: string): Promise<void> {
  await sql`
    INSERT INTO brain.ku_evidence (revision_id, source_id, locator, stance, source_key)
    VALUES (${revisionId}::uuid, ${sourceId}::uuid, '{"section":"intro"}'::jsonb, 'supports',
            ${`seed-key-${next()}`})
  `.execute(txOf(tx));
}

export async function seedRelation(
  tx: Tx,
  input: {
    readonly from: string;
    readonly to: string;
    readonly relation?: string;
    readonly status?: 'proposed' | 'accepted' | 'retired';
    readonly changesetId?: string | null;
    readonly validTo?: string | null;
  },
): Promise<void> {
  await sql`
    INSERT INTO brain.ku_relation (from_unit, to_unit, relation, origin, status, changeset_id, valid_to)
    VALUES (
      ${input.from}::uuid, ${input.to}::uuid, ${input.relation ?? 'supports'}, 'human',
      ${input.status ?? 'accepted'}, ${input.changesetId ?? null}::uuid,
      ${input.validTo ?? null}::timestamptz
    )
  `.execute(txOf(tx));
}

export async function seedAnchor(
  tx: Tx,
  unitId: string,
  path: string,
  symbol: string | null = null,
): Promise<void> {
  await sql`
    INSERT INTO brain.code_anchor (unit_id, repo, path, symbol, blob_sha, snippet_hash)
    VALUES (${unitId}::uuid, 'seeded/repo', ${path}, ${symbol}, ${'a'.repeat(40)}, ${'c'.repeat(64)})
  `.execute(txOf(tx));
}

export async function seedEmbedding(
  tx: Tx,
  revisionId: string,
  model: string,
  vector: readonly number[],
): Promise<void> {
  await sql`
    INSERT INTO public.ku_embedding (revision_id, model, content_hash, embedding)
    VALUES (${revisionId}::uuid, ${model}, 'seed-hash', ${`[${vector.join(',')}]`}::vector)
  `.execute(txOf(tx));
}

/**
 * Fills a workspace with `count` published units of one revision each, one anchor each and fresh
 * planner statistics, so plan and timing checks run against realistic table sizes. Statements are three
 * pseudo-random words each, so a query built from one statement matches one unit.
 */
export async function seedBulkUnits(
  tx: Tx,
  workspaceId: string,
  count: number,
): Promise<readonly { readonly key: string; readonly statement: string }[]> {
  const db = txOf(tx);
  await sql`
    INSERT INTO brain.knowledge_unit (
      workspace_id, key, flavour, status, confidence, classification, half_life, scope,
      effective_classification
    )
    SELECT ${workspaceId}::uuid, 'bulk/' || translate(substr(md5(g::text), 1, 12), '0123456789abcdef', 'ghijklmnopqrstuv') || '-' || g, 'fact', 'accepted', 'inferred', 'internal',
           'medium', '{"domains":[],"concepts":[],"repos":[]}'::jsonb, 'internal'
    FROM generate_series(1, ${count}::int) g
  `.execute(db);
  await sql`
    INSERT INTO brain.ku_revision (
      unit_id, rev, schema_id, body, statement, origin, actor, change_kind, review_status
    )
    SELECT u.id, 1, 'ambrosio.ku/fact@1', '{}'::jsonb,
           substr(md5(substring(u.key from '-([0-9]+)$') || 's'), 1, 12)
             || ' ' || substr(md5(substring(u.key from '-([0-9]+)$') || 't'), 1, 12)
             || ' ' || substr(md5(substring(u.key from '-([0-9]+)$') || 'u'), 1, 12),
           'human', 'seed', 'create', 'accepted'
    FROM brain.knowledge_unit u
    WHERE u.workspace_id = ${workspaceId}::uuid
  `.execute(db);
  await sql`
    INSERT INTO brain.code_anchor (unit_id, repo, path, blob_sha, snippet_hash)
    SELECT u.id, 'seeded/repo', 'src/bulk/file-' || substring(u.key from '-([0-9]+)$') || '.ts', ${'a'.repeat(40)}, ${'c'.repeat(64)}
    FROM brain.knowledge_unit u
    WHERE u.workspace_id = ${workspaceId}::uuid
  `.execute(db);
  await sql`ANALYZE brain.knowledge_unit`.execute(db);
  await sql`ANALYZE brain.ku_revision`.execute(db);
  await sql`ANALYZE brain.code_anchor`.execute(db);
  const sample = await sql<{ key: string; statement: string }>`
    SELECT u.key, r.statement
    FROM brain.knowledge_unit u
    JOIN brain.ku_revision r ON r.unit_id = u.id
    WHERE u.workspace_id = ${workspaceId}::uuid
    ORDER BY md5(u.key)
    LIMIT 40
  `.execute(db);
  return sample.rows;
}

/** An open proposal that reports the target unit with the given flags. */
export async function seedFlaggedProposal(
  tx: Tx,
  input: {
    readonly workspaceId: string;
    readonly unitId: string;
    readonly flags: readonly string[];
  },
): Promise<void> {
  const validation = {
    extras: {
      targetUnitId: input.unitId,
      originKeys: [],
      authorityClass: 'document',
      flags: [...input.flags],
    },
  };
  await sql`
    INSERT INTO work.proposal (
      workspace_id, kind, op, payload, payload_hash, base_rev, rationale, evidence, produced_by,
      status, validation, risk_class
    ) VALUES (
      ${input.workspaceId}::uuid, 'ku_deprecate', 'DEPRECATE', '{}'::jsonb,
      ${SEED_BATCH_HASH}, 1, 'seeded recheck', '[]'::jsonb, 'seed', 'open',
      ${JSON.stringify(validation)}::jsonb, 'B'
    )
  `.execute(txOf(tx));
}

/** An active embedding index for the workspace, so semantic retrieval has a model to search. */
export async function seedEmbeddingIndex(
  tx: Tx,
  workspaceId: string,
  modelVersion: string,
): Promise<void> {
  await sql`
    INSERT INTO brain.embedding_index_registry (
      workspace_id, model_profile, quantization, status, embedding_model_version, activated_at
    ) VALUES (${workspaceId}::uuid, 'seed-profile', 'float32', 'active', ${modelVersion}, now())
  `.execute(txOf(tx));
}

/** Leaves the role set with `SET LOCAL ROLE`, returning to the login used for seeding. */
export async function resetRole(tx: Tx): Promise<void> {
  await sql`RESET ROLE`.execute(txOf(tx));
}

/** The names of the plan nodes (scans and others) found anywhere in an EXPLAIN plan. */
export function planNodes(
  plan: readonly unknown[],
): readonly { type: string; index: string | null; relation: string | null }[] {
  const found: { type: string; index: string | null; relation: string | null }[] = [];
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    if (typeof value !== 'object' || value === null) {
      return;
    }
    const record = value as Record<string, unknown>;
    const type = record['Node Type'];
    if (typeof type === 'string') {
      const index = record['Index Name'];
      const relation = record['Relation Name'];
      found.push({
        type,
        index: typeof index === 'string' ? index : null,
        relation: typeof relation === 'string' ? relation : null,
      });
    }
    Object.values(record).forEach(visit);
  };
  visit(plan);
  return found;
}

/** Plan of a statement from `EXPLAIN (FORMAT JSON)`, for tests that check which indexes it uses. */
export async function explain(tx: Tx, statement: RawBuilder<unknown>): Promise<readonly unknown[]> {
  const db = txOf(tx);
  const compiled = statement.compile(db);
  const result = await db.executeQuery<{ 'QUERY PLAN': unknown }>(
    CompiledQuery.raw(`EXPLAIN (FORMAT JSON) ${compiled.sql}`, [...compiled.parameters]),
  );
  const plan = result.rows[0]?.['QUERY PLAN'];
  return Array.isArray(plan) ? (plan as unknown[]) : [];
}

/**
 * Removes the committed rows a concurrency test created in one workspace. Those tests never commit
 * a revision (revisions cannot be deleted), so only proposals, units and the workspace remain.
 */
export async function purgeWorkspace(
  db: Transaction<Database>,
  workspaceId: string,
): Promise<void> {
  await sql`DELETE FROM work.proposal WHERE workspace_id = ${workspaceId}::uuid`.execute(db);
  await sql`DELETE FROM brain.knowledge_unit WHERE workspace_id = ${workspaceId}::uuid`.execute(db);
  await sql`DELETE FROM brain.workspace WHERE id = ${workspaceId}::uuid`.execute(db);
}

/** Thrown inside a held transaction to end it with a rollback while carrying what it observed. */
export class HeldRollback<Outcome = undefined> extends Error {
  readonly outcome: Outcome;

  constructor(outcome: Outcome) {
    super('held transaction rolled back');
    this.outcome = outcome;
  }
}

/** A promise that settles when `open` is called. */
export function createGate(): { readonly passed: Promise<void>; readonly open: () => void } {
  let open: () => void = () => undefined;
  const passed = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { passed, open };
}

/** True when the promise settles within the given time; used to show that a statement is blocked. */
export async function settlesWithin(
  promise: Promise<unknown>,
  milliseconds: number,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => {
      resolve(false);
    }, milliseconds);
  });
  try {
    return await Promise.race([
      promise.then(
        () => true,
        () => true,
      ),
      timeout,
    ]);
  } finally {
    clearTimeout(timer);
  }
}
