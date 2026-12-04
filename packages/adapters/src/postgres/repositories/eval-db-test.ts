// SPDX-License-Identifier: Apache-2.0
/**
 * Helpers for the evaluation repository integration tests. The eval pool of the tests is the owner
 * login started with the eval role, so a transaction behaves like one of the real eval login: it
 * may call the sandbox functions and read the eval schema but nothing else. Fixture rows are written
 * by switching to the owner inside the transaction, which is always rolled back.
 */

import type { EvalTx } from '@ambrosio/app-eval';
import type { Tx } from '@ambrosio/app-kit';
import type { Clock, Result } from '@ambrosio/kernel';
import type { GoldenQuestion } from '@ambrosio/schemas';
import { Pool } from 'pg';
import { Kysely, PostgresDialect, sql } from 'kysely';

import type { Database } from '../db-types.js';
import { PgEvalUnitOfWork } from '../eval-sandbox-schema.js';
import { txOf } from '../unit-of-work.js';
import { seedSource } from './knowledge-db-test.js';
import { ownerTestDatabaseUrl } from './repository-db-test.js';

let sequence = 0;

function next(): number {
  sequence += 1;
  return sequence;
}

/**
 * A well-formed uuid derived from a counter, so ids are deterministic within one test run. Each
 * test file passes its own lane, which keeps files that run in parallel from minting the same id.
 */
export function sequentialUuid(lane: number): string {
  return `00000000-0000-4000-8000-${lane.toString(16).padStart(4, '0')}${next().toString(16).padStart(8, '0')}`;
}

/** The owner login with the eval role applied at session start; undefined when tests are not configured. */
export function evalTestDatabaseUrl(): string | undefined {
  const owner = ownerTestDatabaseUrl();
  if (owner === undefined) {
    return undefined;
  }
  const url = new URL(owner);
  url.searchParams.set('options', '-c role=ambrosio_eval');
  return url.toString();
}

export type EvalTestPool = {
  readonly db: Kysely<Database>;
  readonly uow: PgEvalUnitOfWork;
  /** Statements sent through this pool, in order. */
  readonly statements: readonly string[];
  close(): Promise<void>;
};

/** An eval-role pool that records every statement it sends. */
export function openEvalTestPool(): EvalTestPool {
  const connectionString = evalTestDatabaseUrl();
  if (connectionString === undefined) {
    throw new Error('database test urls are not configured');
  }
  const statements: string[] = [];
  const pool = new Pool({ connectionString, max: 4 });
  pool.on('error', () => undefined);
  const db = new Kysely<Database>({
    dialect: new PostgresDialect({ pool }),
    log: (event) => {
      statements.push(event.query.sql);
    },
  });
  return {
    db,
    uow: new PgEvalUnitOfWork(db),
    statements,
    async close(): Promise<void> {
      await db.destroy();
    },
  };
}

class RolledBack extends Error {
  readonly outcome: unknown;

  constructor(outcome: unknown) {
    super('rolled back');
    this.outcome = outcome;
  }
}

/** Runs `fn` as the eval role in a transaction that is always rolled back. */
export async function rolledBackAsEval<T>(
  fn: (tx: EvalTx, pool: EvalTestPool) => Promise<T>,
): Promise<T> {
  const pool = openEvalTestPool();
  try {
    await pool.uow.run(async (tx) => {
      throw new RolledBack(await fn(tx, pool));
    });
  } catch (error) {
    if (error instanceof RolledBack) {
      return error.outcome as T;
    }
    throw error;
  } finally {
    await pool.close();
  }
  throw new Error('transaction did not roll back');
}

/** Runs `write` with the owner's rights inside the open eval transaction, then returns to the eval role. */
export async function asOwner<T>(tx: Tx, write: () => Promise<T>): Promise<T> {
  await sql`SET LOCAL ROLE ambrosio_owner`.execute(txOf(tx));
  const value = await write();
  await sql`SET LOCAL ROLE ambrosio_eval`.execute(txOf(tx));
  return value;
}

/**
 * A source that currently has the given classification. Stored sources top out at confidential, so
 * a restricted source is a confidential one with a recorded reclassification.
 */
export async function seedClassifiedSource(
  tx: Tx,
  workspaceId: string,
  classification: 'public' | 'internal' | 'confidential' | 'restricted',
): Promise<string> {
  const stored = await seedSource(
    tx,
    workspaceId,
    classification === 'restricted' ? 'confidential' : classification,
  );
  if (classification === 'restricted') {
    await sql`
      INSERT INTO work.source_event (
        source_id, source_key, kind, actor, new_classification, reason
      ) VALUES (
        ${stored.id}::uuid, ${stored.originKey}, 'reclassified', 'seed', 'restricted',
        'seeded narrowing'
      )
    `.execute(txOf(tx));
  }
  return stored.id;
}

export type TimedChangesetStatus =
  'published' | 'reverted' | 'staged' | 'blocked' | 'abandoned' | 'safety_blocked';

export type TimedChangesetOptions = {
  readonly status: TimedChangesetStatus;
  readonly publishedAt?: string;
  readonly revertedAt?: string;
};

const BATCH_HASH = `sha256:${'d'.repeat(64)}`;

/** A changeset in the given state, published and reverted at the given instants. */
export async function seedTimedChangeset(
  tx: Tx,
  options: TimedChangesetOptions,
): Promise<{ readonly id: string; readonly watermark: number | null }> {
  const { status } = options;
  const published = status === 'published' || status === 'reverted';
  const dbStatus = status === 'safety_blocked' || status === 'blocked' ? 'blocked' : status;
  const verdict = published
    ? 'pass'
    : status === 'safety_blocked'
      ? 'safety_block'
      : status === 'blocked'
        ? 'quality_block'
        : null;
  const result = await sql<{ id: string; watermark: string | null }>`
    INSERT INTO brain.changeset (
      batch_hash, proposal_ids, status, staged_by, gate_verdict, watermark, revert_watermark,
      published_at, reverted_at, abandoned_at, abandon_reason
    ) VALUES (
      ${BATCH_HASH}, ARRAY[gen_random_uuid()], ${dbStatus}, 'seed', ${verdict},
      ${published ? sql`nextval('brain.changeset_watermark_seq')` : null},
      ${status === 'reverted' ? sql`nextval('brain.changeset_watermark_seq')` : null},
      ${published ? (options.publishedAt ?? null) : null}::timestamptz,
      ${status === 'reverted' ? (options.revertedAt ?? null) : null}::timestamptz,
      ${status === 'abandoned' ? sql`now()` : null},
      ${status === 'abandoned' ? 'seeded abandonment' : null}
    )
    RETURNING id, watermark::text AS watermark
  `.execute(txOf(tx));
  const row = result.rows[0];
  if (row === undefined) {
    throw new Error('seed statement returned no row');
  }
  return { id: row.id, watermark: row.watermark === null ? null : Number(row.watermark) };
}

export type RevisionAtOptions = {
  readonly statement?: string;
  readonly changesetId?: string | null;
  readonly restoresChangesetId?: string | null;
  readonly createdAt?: string;
  readonly unitStatus?: 'accepted' | 'deprecated' | 'superseded';
  readonly supersededBy?: string | null;
  readonly runId?: string | null;
};

/** A revision with explicit placement on the time line; the other columns take fixed seed values. */
export async function seedRevisionAt(
  tx: Tx,
  unitId: string,
  rev: number,
  options: RevisionAtOptions = {},
): Promise<string> {
  const result = await sql<{ id: string }>`
    INSERT INTO brain.ku_revision (
      unit_id, rev, schema_id, body, statement, origin, actor, change_kind, review_status,
      changeset_id, restores_changeset_id, unit_status, superseded_by, run_id, created_at
    ) VALUES (
      ${unitId}::uuid, ${rev}, 'ambrosio.ku/fact@1', '{}'::jsonb,
      ${options.statement ?? `statement ${rev}`}, 'human', 'seed',
      ${rev === 1 ? 'create' : 'edit'}, 'accepted',
      ${options.changesetId ?? null}::uuid, ${options.restoresChangesetId ?? null}::uuid,
      ${options.unitStatus ?? 'accepted'}, ${options.supersededBy ?? null}::uuid,
      ${options.runId ?? null}::uuid, coalesce(${options.createdAt ?? null}::timestamptz, now())
    )
    RETURNING id
  `.execute(txOf(tx));
  const row = result.rows[0];
  if (row === undefined) {
    throw new Error('seed statement returned no row');
  }
  return row.id;
}

/** A work item of the workspace with one run, so a revision can be written "by a run of" it. */
export async function seedWorkItemRun(
  tx: Tx,
  workspaceId: string,
): Promise<{ readonly workItemId: string; readonly runId: string }> {
  const db = txOf(tx);
  const item = await sql<{ id: string }>`
    INSERT INTO public.work_item (workspace_id, source, origin, title, status)
    VALUES (${workspaceId}::uuid, 'local', 'local', 'Seeded work item', 'inbox')
    RETURNING id
  `.execute(db);
  const workItemId = item.rows[0]?.id;
  if (workItemId === undefined) {
    throw new Error('seed statement returned no row');
  }
  const run = await sql<{ id: string }>`
    INSERT INTO public.run (work_item_id, workflow_key, workflow_version, status, runner)
    VALUES (${workItemId}::uuid, 'seeded', '1', 'succeeded', 'manual')
    RETURNING id
  `.execute(db);
  const runId = run.rows[0]?.id;
  if (runId === undefined) {
    throw new Error('seed statement returned no row');
  }
  return { workItemId, runId };
}

/** Records, instead of performing, the filesystem work of a sandbox manager. */
export class RecordingSandboxFileSystem {
  readonly directories: string[] = [];
  readonly files = new Map<string, string>();
  readonly removed: string[] = [];

  mkdir0700(path: string): Promise<void> {
    this.directories.push(path);
    return Promise.resolve();
  }

  writeFileAtomic(path: string, text: string): Promise<void> {
    this.files.set(path, text);
    return Promise.resolve();
  }

  removeTree(path: string): Promise<void> {
    this.removed.push(path);
    for (const file of [...this.files.keys()]) {
      if (file.startsWith(`${path}/`)) {
        this.files.delete(file);
      }
    }
    return Promise.resolve();
  }
}

/** A clock that stands still until it is moved, so a written timestamp is known to the test. */
export class TestClock implements Clock {
  private current: Date;

  constructor(start: string) {
    this.current = new Date(start);
  }

  now(): Date {
    return new Date(this.current.getTime());
  }

  set(instant: string): void {
    this.current = new Date(instant);
  }
}

/** A confirmed golden question with a fresh id and a canary derived from it. */
export function goldenQuestionOf(
  lane: number,
  overrides: Partial<GoldenQuestion> = {},
): GoldenQuestion {
  const id = overrides.id ?? sequentialUuid(lane);
  return {
    id,
    stratum: 'current',
    scope: 'scope-a',
    asOf: '2026-03-10T00:00:00.000Z',
    split: 'held-out',
    origin: 'intake',
    question: 'What is the current retention period for audit exports?',
    goldUnitKeys: ['policy/audit-retention'],
    goldEvidence: [],
    canary: `amb-canary-${id}`,
    status: 'confirmed',
    updatedAt: '2026-03-01T00:00:00.000Z',
    ...overrides,
  };
}

/** Runs a call the database is expected to refuse, then restores the transaction so it stays usable. */
export async function attempt<T>(tx: Tx, call: () => Promise<Result<T>>): Promise<Result<T>> {
  await sql`SAVEPOINT attempt`.execute(txOf(tx));
  const result = await call();
  await sql`ROLLBACK TO SAVEPOINT attempt`.execute(txOf(tx));
  return result;
}

/** The value of a successful result; a failure here is a broken fixture, not a behaviour under test. */
export function must<T>(result: Result<T>): T {
  if (!result.ok) {
    throw new Error(`expected success, got ${result.error.code}: ${result.error.message}`);
  }
  return result.value;
}

/** The error code of a result, or `ok`. */
export function codeOf<T>(result: Result<T>): string {
  return result.ok ? 'ok' : result.error.code;
}
