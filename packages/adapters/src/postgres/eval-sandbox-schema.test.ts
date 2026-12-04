// SPDX-License-Identifier: Apache-2.0
import type { EvalTx, SandboxHandle } from '@ambrosio/app-eval';
import type { EmbedBatcher, HardFilters, ShapedRetrievalQuery } from '@ambrosio/app-knowledge';
import { buildHardFilters, type Classification } from '@ambrosio/domain-knowledge';
import { ok } from '@ambrosio/kernel';
import { sql } from 'kysely';
import { describe, expect, it } from 'vitest';

import { createDatabase, mapPgError } from './db.js';
import {
  PgEvalSandboxSchemaManager,
  PgEvalUnitOfWork,
  PgSandboxCandidatesRepository,
} from './eval-sandbox-schema.js';
import {
  RecordingSandboxFileSystem,
  asOwner,
  openEvalTestPool,
  rolledBackAsEval,
  seedRevisionAt,
  seedTimedChangeset,
  seedWorkItemRun,
  sequentialUuid,
  type EvalTestPool,
} from './repositories/eval-db-test.js';
import {
  seedEmbedding,
  seedEvidence,
  seedRelation,
  seedSource,
  seedUnit,
  seedWorkspace,
} from './repositories/knowledge-db-test.js';
import {
  databaseTestsConfigured,
  ownerTestDatabaseUrl,
} from './repositories/repository-db-test.js';
import { txOf } from './unit-of-work.js';

const configured = databaseTestsConfigured();
const SCRATCH_ROOT = '/workspace/eval/scratch';
const LANE = 1;
const COMMITTED_RUN_ID = '00000000-0000-4000-8000-000000c0de01';

function day(n: number): string {
  return `2026-03-${String(n).padStart(2, '0')}T00:00:00.000Z`;
}

function managerOf(pool: EvalTestPool, fs: RecordingSandboxFileSystem): PgEvalSandboxSchemaManager {
  return new PgEvalSandboxSchemaManager(pool.db, fs, SCRATCH_ROOT);
}

async function sandboxOf(
  tx: EvalTx,
  manager: PgEvalSandboxSchemaManager,
  input: { readonly asOf?: string; readonly ceiling?: Classification } = {},
): Promise<{ readonly handle: SandboxHandle; readonly revisions: number }> {
  const created = await manager.create(tx, sequentialUuid(LANE));
  if (!created.ok) {
    throw new Error(`sandbox creation failed: ${created.error.message}`);
  }
  const replayed = await manager.replay(
    tx,
    created.value,
    input.asOf ?? day(20),
    input.ceiling ?? 'internal',
  );
  if (!replayed.ok) {
    throw new Error(`sandbox replay failed: ${replayed.error.message}`);
  }
  return { handle: created.value, revisions: replayed.value.revisions };
}

type SandboxRevision = {
  revision_id: string;
  unit_key: string;
  statement: string;
  visible_from: Date;
  visible_until: Date | null;
  work_item_id: string | null;
};

async function sandboxRevisions(tx: EvalTx, handle: SandboxHandle): Promise<SandboxRevision[]> {
  const rows = await sql<SandboxRevision>`
    SELECT revision_id, unit_key, statement, visible_from, visible_until, work_item_id
    FROM ${sql.id(handle.schema, 'revision')}
    ORDER BY unit_key, visible_from, revision_id
  `.execute(txOf(tx));
  return rows.rows;
}

async function sandboxIds(
  tx: EvalTx,
  handle: SandboxHandle,
  table: 'evidence' | 'source' | 'embedding',
  column: string,
): Promise<string[]> {
  const rows = await sql<{ value: string }>`
    SELECT ${sql.id(column)}::text AS value FROM ${sql.id(handle.schema, table)} ORDER BY 1
  `.execute(txOf(tx));
  return rows.rows.map((row) => row.value);
}

async function schemaExists(tx: EvalTx, schema: string): Promise<boolean> {
  const rows = await sql<{ present: boolean }>`
    SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname = ${schema}) AS present
  `.execute(txOf(tx));
  return rows.rows[0]?.present === true;
}

type History = {
  readonly workspaceId: string;
  readonly alphaOriginal: string;
  readonly alphaRevised: string;
  readonly alphaUnit: string;
  readonly betaUnit: string;
  readonly betaRevision: string;
  readonly restrictedRevision: string;
  readonly stagedRevision: string;
  readonly blockedRevision: string;
  readonly abandonedRevision: string;
  readonly safetyBlockedRevision: string;
  readonly revertedRevision: string;
  readonly confidentialRevision: string;
  readonly aboveCeilingSource: string;
  readonly liveSource: string;
  readonly withdrawnLaterSource: string;
  readonly withdrawnEarlierSource: string;
  readonly workItemRevision: string;
  readonly workItemId: string;
};

/** Writes a small brain history with one revision of every kind the replay must treat differently. */
async function seedHistory(tx: EvalTx): Promise<History> {
  return asOwner(tx, async () => {
    const workspaceId = await seedWorkspace(tx, 'sandbox');
    const first = await seedTimedChangeset(tx, { status: 'published', publishedAt: day(1) });
    const fifth = await seedTimedChangeset(tx, { status: 'published', publishedAt: day(5) });
    const reverted = await seedTimedChangeset(tx, {
      status: 'reverted',
      publishedAt: day(2),
      revertedAt: day(8),
    });
    const staged = await seedTimedChangeset(tx, { status: 'staged' });
    const blocked = await seedTimedChangeset(tx, { status: 'blocked' });
    const abandoned = await seedTimedChangeset(tx, { status: 'abandoned' });
    const safetyBlocked = await seedTimedChangeset(tx, { status: 'safety_blocked' });

    const alpha = await seedUnit(tx, workspaceId, { key: 'sandbox/alpha' });
    const alphaOriginal = await seedRevisionAt(tx, alpha.id, 1, {
      changesetId: first.id,
      statement: 'alpha original wording',
    });
    const alphaRevised = await seedRevisionAt(tx, alpha.id, 2, {
      changesetId: fifth.id,
      statement: 'alpha revised wording',
    });
    const beta = await seedUnit(tx, workspaceId, { key: 'sandbox/beta' });
    const betaRevision = await seedRevisionAt(tx, beta.id, 1, {
      changesetId: first.id,
      statement: 'beta standing wording',
    });
    const restricted = await seedUnit(tx, workspaceId, {
      key: 'sandbox/restricted',
      classification: 'restricted',
    });
    const restrictedRevision = await seedRevisionAt(tx, restricted.id, 1, {
      changesetId: first.id,
      statement: 'restricted private wording',
    });
    const confidential = await seedUnit(tx, workspaceId, {
      key: 'sandbox/confidential',
      classification: 'confidential',
    });
    const confidentialRevision = await seedRevisionAt(tx, confidential.id, 1, {
      changesetId: first.id,
      statement: 'confidential sealed wording',
    });
    const stagedRevision = await seedRevisionAt(
      tx,
      (await seedUnit(tx, workspaceId, { key: 'sandbox/staged' })).id,
      1,
      { changesetId: staged.id, statement: 'staged pending wording' },
    );
    const blockedRevision = await seedRevisionAt(
      tx,
      (await seedUnit(tx, workspaceId, { key: 'sandbox/blocked' })).id,
      1,
      { changesetId: blocked.id, statement: 'blocked refused wording' },
    );
    const abandonedRevision = await seedRevisionAt(
      tx,
      (await seedUnit(tx, workspaceId, { key: 'sandbox/abandoned' })).id,
      1,
      { changesetId: abandoned.id, statement: 'abandoned dropped wording' },
    );
    const safetyBlockedRevision = await seedRevisionAt(
      tx,
      (await seedUnit(tx, workspaceId, { key: 'sandbox/safety' })).id,
      1,
      { changesetId: safetyBlocked.id, statement: 'safety flagged wording' },
    );
    const revertedRevision = await seedRevisionAt(
      tx,
      (await seedUnit(tx, workspaceId, { key: 'sandbox/reverted' })).id,
      1,
      { changesetId: reverted.id, statement: 'reverted short lived wording' },
    );

    const live = await seedSource(tx, workspaceId, 'internal');
    await seedEvidence(tx, alphaRevised, live.id);
    const aboveCeiling = await seedSource(tx, workspaceId, 'confidential');
    await seedEvidence(tx, betaRevision, aboveCeiling.id);
    const withdrawnLater = await seedSource(tx, workspaceId, 'internal');
    await seedEvidence(tx, alphaOriginal, withdrawnLater.id);
    await sql`
      UPDATE brain.ku_evidence SET withdrawn_at = ${day(3)}::timestamptz
      WHERE revision_id = ${alphaOriginal}::uuid AND source_id = ${withdrawnLater.id}::uuid
    `.execute(txOf(tx));
    const withdrawnEarlier = await seedSource(tx, workspaceId, 'internal');
    await seedEvidence(tx, revertedRevision, withdrawnEarlier.id);
    await sql`
      UPDATE brain.ku_evidence SET withdrawn_at = ${day(3)}::timestamptz
      WHERE revision_id = ${revertedRevision}::uuid AND source_id = ${withdrawnEarlier.id}::uuid
    `.execute(txOf(tx));

    const { workItemId, runId } = await seedWorkItemRun(tx, workspaceId);
    const workItemRevision = await seedRevisionAt(
      tx,
      (await seedUnit(tx, workspaceId, { key: 'sandbox/work-item' })).id,
      1,
      { statement: 'work item draft wording', runId, createdAt: day(10) },
    );

    await seedEmbedding(tx, alphaRevised, 'seed-embedder@1', [0.9, 0.1, 0]);
    await seedEmbedding(tx, betaRevision, 'seed-embedder@1', [0, 1, 0]);
    await seedEmbedding(tx, stagedRevision, 'seed-embedder@1', [1, 0, 0]);

    return {
      workspaceId,
      alphaOriginal,
      alphaRevised,
      alphaUnit: alpha.id,
      betaUnit: beta.id,
      betaRevision,
      restrictedRevision,
      stagedRevision,
      blockedRevision,
      abandonedRevision,
      safetyBlockedRevision,
      revertedRevision,
      confidentialRevision,
      aboveCeilingSource: aboveCeiling.id,
      liveSource: live.id,
      withdrawnLaterSource: withdrawnLater.id,
      withdrawnEarlierSource: withdrawnEarlier.id,
      workItemRevision,
      workItemId,
    };
  });
}

function filtersOf(workspaceId: string, ceiling: Classification = 'internal'): HardFilters {
  return buildHardFilters({
    workspaceId,
    brainScopes: [],
    classificationCeiling: ceiling,
    watermark: 0,
    asOf: { iso: day(20), precision: 'instant' },
  });
}

function queryOf(
  filters: HardFilters,
  overrides: { readonly lex?: readonly string[]; readonly vec?: readonly string[] } = {},
): ShapedRetrievalQuery {
  return {
    shaped: {
      cacheKey: 'sandbox-test',
      lex: overrides.lex ?? [],
      vec: overrides.vec ?? [],
      concepts: [],
      asOf: { iso: day(20), precision: 'instant', source: 'explicit' },
    },
    touchedPaths: [],
    symbols: [],
    filters,
    limit: 10,
  };
}

function embedderOf(vector: readonly number[]): EmbedBatcher {
  return {
    embed: (input) =>
      Promise.resolve(
        ok({
          vectors: input.texts.map(() => Float32Array.from(vector)),
          modelVersion: 'seed-embedder@1',
        }),
      ),
  };
}

function handleOf(runHex: string): SandboxHandle {
  return {
    runId: `${runHex.slice(0, 8)}-${runHex.slice(8, 12)}-${runHex.slice(12, 16)}-${runHex.slice(16, 20)}-${runHex.slice(20)}`,
    runHex,
    schema: `eval_run_${runHex}`,
    scratchDir: `${SCRATCH_ROOT}/${runHex}`,
  };
}

describe('PgSandboxCandidatesRepository construction', () => {
  const question = { asOf: day(5), workItemId: null } as const;
  const valid = handleOf('0123456789abcdef0123456789abcdef');

  it('refuses a handle whose schema is not the one derived from its run id', () => {
    expect(
      () => new PgSandboxCandidatesRepository({ ...valid, schema: 'public' }, question),
    ).toThrow(/sandbox handle/);
  });

  it('refuses a handle whose run id is not 32 lowercase hexadecimal characters', () => {
    expect(
      () =>
        new PgSandboxCandidatesRepository(handleOf('ABCDEF0123456789ABCDEF0123456789'), question),
    ).toThrow(/sandbox handle/);
  });

  it('refuses a question whose instant is not a timestamp', () => {
    expect(
      () => new PgSandboxCandidatesRepository(valid, { asOf: 'yesterday', workItemId: null }),
    ).toThrow(/instant/);
  });

  it('refuses a question whose work item is not a uuid', () => {
    expect(
      () => new PgSandboxCandidatesRepository(valid, { asOf: day(5), workItemId: 'not-a-uuid' }),
    ).toThrow(/work item/);
  });

  it('has no structural anchors, no cache epoch, no watermark and no change feed', async () => {
    const repository = new PgSandboxCandidatesRepository(valid, question);

    expect(await repository.structural()).toEqual({ ok: true, value: [] });
    expect(await repository.currentEpoch()).toEqual({ ok: true, value: 0 });
    expect(await repository.currentWatermark()).toEqual({ ok: true, value: 0 });
    expect(await repository.changesBetween()).toEqual({ ok: true, value: [] });
  });
});

describe.skipIf(!configured)('PgEvalUnitOfWork', () => {
  it('runs the callback on a connection that holds the eval role', async () => {
    const pool = openEvalTestPool();
    try {
      const role = await pool.uow.run(async (tx) => {
        const result = await sql<{ name: string }>`SELECT current_user::text AS name`.execute(
          txOf(tx),
        );
        return result.rows[0]?.name;
      });

      expect(role).toBe('ambrosio_eval');
    } finally {
      await pool.close();
    }
  });

  it('refuses a connection of the schema owner that has not taken the eval role', async () => {
    const owner = ownerTestDatabaseUrl();
    if (owner === undefined) {
      throw new Error('database test urls are not configured');
    }
    const handle = createDatabase({ connectionString: owner });
    try {
      const uow = new PgEvalUnitOfWork(handle.db);

      await expect(uow.run(() => Promise.resolve('reached'))).rejects.toMatchObject({
        failure: { code: 'forbidden' },
      });
    } finally {
      await handle.close();
    }
  });

  it('refuses the application connection', async () => {
    const url = process.env['AMBROSIO_TEST_DATABASE_URL'];
    if (url === undefined) {
      throw new Error('database test urls are not configured');
    }
    const handle = createDatabase({ connectionString: url });
    try {
      const uow = new PgEvalUnitOfWork(handle.db);

      await expect(uow.run(() => Promise.resolve('reached'))).rejects.toMatchObject({
        failure: { code: 'forbidden' },
      });
    } finally {
      await handle.close();
    }
  });

  it('keeps refusing on later runs after a refusal', async () => {
    const owner = ownerTestDatabaseUrl();
    if (owner === undefined) {
      throw new Error('database test urls are not configured');
    }
    const handle = createDatabase({ connectionString: owner });
    try {
      const uow = new PgEvalUnitOfWork(handle.db);
      await expect(uow.run(() => Promise.resolve(1))).rejects.toBeDefined();

      await expect(uow.run(() => Promise.resolve(2))).rejects.toMatchObject({
        failure: { code: 'forbidden' },
      });
    } finally {
      await handle.close();
    }
  });
});

describe.skipIf(!configured)('eval role limits', () => {
  it('lets the eval role create a run schema only through the sandbox function', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      await sql`SAVEPOINT direct_create`.execute(txOf(tx));
      let denied: unknown;
      try {
        await sql`CREATE SCHEMA eval_run_00000000000000000000000000000001`.execute(txOf(tx));
      } catch (error) {
        denied = error;
      }
      await sql`ROLLBACK TO SAVEPOINT direct_create`.execute(txOf(tx));
      await sql`SELECT eval.create_run_schema('00000000000000000000000000000001')`.execute(
        txOf(tx),
      );
      return {
        denied,
        created: await schemaExists(tx, 'eval_run_00000000000000000000000000000001'),
      };
    });

    expect(outcome.denied).toBeDefined();
    expect(mapPgError(outcome.denied).code).toBe('forbidden');
    expect(outcome.created).toBe(true);
  });

  it('cannot insert a proposal, whatever the sandbox holds', async () => {
    const denied = await rolledBackAsEval(async (tx) => {
      await sql`SAVEPOINT proposal_write`.execute(txOf(tx));
      try {
        await sql`
          INSERT INTO work.proposal (workspace_id, kind, payload, status)
          VALUES (gen_random_uuid(), 'new_unit', '{}'::jsonb, 'pending')
        `.execute(txOf(tx));
        return undefined;
      } catch (error) {
        return error;
      }
    });

    expect(mapPgError(denied).code).toBe('forbidden');
  });

  it('cannot read revision statements outside the replay functions', async () => {
    const denied = await rolledBackAsEval(async (tx) => {
      await sql`SAVEPOINT revision_read`.execute(txOf(tx));
      try {
        await sql`SELECT statement FROM brain.ku_revision LIMIT 1`.execute(txOf(tx));
        return undefined;
      } catch (error) {
        return error;
      }
    });

    expect(mapPgError(denied).code).toBe('forbidden');
  });
});

describe.skipIf(!configured)('eval sandbox functions', () => {
  it('refuses a run id that is not 32 lowercase hexadecimal characters', async () => {
    const refusals = await rolledBackAsEval(async (tx) => {
      const attempts = [
        'abc',
        '0123456789ABCDEF0123456789ABCDEF',
        '0123456789abcdef0123456789abcdeg',
        '0123456789abcdef0123456789abcdef0',
        '',
      ];
      const caught: unknown[] = [];
      for (const attempt of attempts) {
        await sql`SAVEPOINT attempt`.execute(txOf(tx));
        try {
          await sql`SELECT eval.create_run_schema(${attempt})`.execute(txOf(tx));
        } catch (error) {
          caught.push(error);
        }
        await sql`ROLLBACK TO SAVEPOINT attempt`.execute(txOf(tx));
      }
      return caught;
    });

    expect(refusals).toHaveLength(5);
    for (const refusal of refusals) {
      expect(mapPgError(refusal).code).toBe('validation_failed');
    }
  });

  it('gives the eval role usage and create on the new schema and on nothing else', async () => {
    const grants = await rolledBackAsEval(async (tx) => {
      await sql`SELECT eval.create_run_schema('00000000000000000000000000000002')`.execute(
        txOf(tx),
      );
      const result = await sql<{ schema: string; usage: boolean; create: boolean }>`
        SELECT n.nspname::text AS schema,
               has_schema_privilege('ambrosio_eval', n.oid, 'USAGE') AS usage,
               has_schema_privilege('ambrosio_eval', n.oid, 'CREATE') AS create
        FROM pg_catalog.pg_namespace n
        WHERE n.nspname IN ('eval_run_00000000000000000000000000000002', 'brain', 'work', 'public')
        ORDER BY n.nspname
      `.execute(txOf(tx));
      return result.rows;
    });

    expect(grants).toEqual([
      { schema: 'brain', usage: true, create: false },
      { schema: 'eval_run_00000000000000000000000000000002', usage: true, create: true },
      { schema: 'public', usage: true, create: false },
      { schema: 'work', usage: true, create: false },
    ]);
  });

  it('drops only a schema named for a run and never another schema', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      await sql`SAVEPOINT other`.execute(txOf(tx));
      let refused: unknown;
      try {
        await sql`SELECT eval.drop_run_schema('brain')`.execute(txOf(tx));
      } catch (error) {
        refused = error;
      }
      await sql`ROLLBACK TO SAVEPOINT other`.execute(txOf(tx));
      await sql`SELECT eval.create_run_schema('00000000000000000000000000000003')`.execute(
        txOf(tx),
      );
      await sql`SELECT eval.drop_run_schema('00000000000000000000000000000003')`.execute(txOf(tx));
      return {
        refused,
        brainStays: await schemaExists(tx, 'brain'),
        runSchemaGone: !(await schemaExists(tx, 'eval_run_00000000000000000000000000000003')),
      };
    });

    expect(mapPgError(outcome.refused).code).toBe('validation_failed');
    expect(outcome.brainStays).toBe(true);
    expect(outcome.runSchemaGone).toBe(true);
  });

  it('defines every function of the sandbox file as security definer with a fixed search path', async () => {
    const functions = await rolledBackAsEval(async (tx) => {
      const result = await sql<{
        name: string;
        definer: boolean;
        search_path: string | null;
        public_may_execute: boolean;
        eval_may_execute: boolean;
      }>`
        SELECT p.proname::text AS name,
               p.prosecdef AS definer,
               (
                 SELECT substr(setting, 13)
                 FROM unnest(coalesce(p.proconfig, ARRAY[]::text[])) AS setting
                 WHERE setting LIKE 'search_path=%'
               ) AS search_path,
               has_function_privilege('public', p.oid, 'EXECUTE') AS public_may_execute,
               has_function_privilege('ambrosio_eval', p.oid, 'EXECUTE') AS eval_may_execute
        FROM pg_catalog.pg_proc p
        JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'eval'
        ORDER BY p.proname
      `.execute(txOf(tx));
      return result.rows;
    });

    expect(functions.map((row) => row.name)).toEqual([
      'canary_hits',
      'create_run_schema',
      'drop_run_schema',
      'replay_embeddings',
      'replay_evidence',
      'replay_relations',
      'replay_revisions',
      'replay_sources',
      'replay_window',
    ]);
    for (const row of functions) {
      expect(row.definer, `${row.name} is a security definer`).toBe(true);
      expect(row.search_path, `${row.name} fixes its search path`).toMatch(/^pg_catalog, /);
      expect(row.public_may_execute, `${row.name} is closed to everyone`).toBe(false);
      expect(row.eval_may_execute, `${row.name} is open to the eval role`).toBe(true);
    }
  });
});

describe.skipIf(!configured)('PgEvalSandboxSchemaManager', () => {
  it('refuses a run id that is not a uuid before sending any statement', async () => {
    await rolledBackAsEval(async (tx, pool) => {
      const fs = new RecordingSandboxFileSystem();
      const sent = pool.statements.length;

      const outcome = await managerOf(pool, fs).create(tx, 'not-a-uuid');

      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        expect(outcome.error.code).toBe('validation_failed');
      }
      expect(pool.statements.length).toBe(sent);
      expect(fs.directories).toEqual([]);
    });
  });

  it('creates a schema named for the run and a private scratch directory', async () => {
    await rolledBackAsEval(async (tx, pool) => {
      const fs = new RecordingSandboxFileSystem();
      const runId = sequentialUuid(LANE);

      const created = await managerOf(pool, fs).create(tx, runId);

      expect(created.ok).toBe(true);
      if (!created.ok) {
        return;
      }
      const runHex = runId.replaceAll('-', '');
      expect(created.value).toEqual({
        runId,
        runHex,
        schema: `eval_run_${runHex}`,
        scratchDir: `${SCRATCH_ROOT}/${runHex}`,
      });
      expect(await schemaExists(tx, created.value.schema)).toBe(true);
      expect(fs.directories).toEqual([created.value.scratchDir]);
    });
  });

  it('replays published revisions only, so staged, blocked, abandoned and safety-blocked changesets never reach the sandbox', async () => {
    await rolledBackAsEval(async (tx, pool) => {
      const history = await seedHistory(tx);
      const { handle } = await sandboxOf(tx, managerOf(pool, new RecordingSandboxFileSystem()));

      const ids = new Set((await sandboxRevisions(tx, handle)).map((row) => row.revision_id));

      expect(ids.has(history.alphaOriginal)).toBe(true);
      expect(ids.has(history.alphaRevised)).toBe(true);
      expect(ids.has(history.betaRevision)).toBe(true);
      expect(ids.has(history.stagedRevision)).toBe(false);
      expect(ids.has(history.blockedRevision)).toBe(false);
      expect(ids.has(history.abandonedRevision)).toBe(false);
      expect(ids.has(history.safetyBlockedRevision)).toBe(false);
    });
  });

  it('leaves out a unit classified above the ceiling and keeps it when the ceiling allows', async () => {
    await rolledBackAsEval(async (tx, pool) => {
      const history = await seedHistory(tx);
      const manager = managerOf(pool, new RecordingSandboxFileSystem());

      const internal = await sandboxOf(tx, manager, { ceiling: 'internal' });
      const confidential = await sandboxOf(tx, manager, { ceiling: 'confidential' });
      const withinInternal = new Set(
        (await sandboxRevisions(tx, internal.handle)).map((row) => row.revision_id),
      );
      const withinConfidential = new Set(
        (await sandboxRevisions(tx, confidential.handle)).map((row) => row.revision_id),
      );

      expect(withinInternal.has(history.confidentialRevision)).toBe(false);
      expect(withinInternal.has(history.restrictedRevision)).toBe(false);
      expect(withinConfidential.has(history.confidentialRevision)).toBe(true);
      expect(withinConfidential.has(history.restrictedRevision)).toBe(false);
    });
  });

  it('never serves a restricted unit and serves nothing for a ceiling that is not a classification', async () => {
    await rolledBackAsEval(async (tx) => {
      const history = await seedHistory(tx);

      const restricted = await sql<{ revision_id: string }>`
        SELECT revision_id FROM eval.replay_revisions(${day(20)}::timestamptz, 'restricted')
      `.execute(txOf(tx));
      const unknown = await sql<{ revision_id: string }>`
        SELECT revision_id FROM eval.replay_revisions(${day(20)}::timestamptz, 'unheard-of')
      `.execute(txOf(tx));

      const restrictedIds = restricted.rows.map((row) => row.revision_id);
      expect(restrictedIds).toContain(history.confidentialRevision);
      expect(restrictedIds).not.toContain(history.restrictedRevision);
      expect(unknown.rows).toEqual([]);
    });
  });

  it('leaves out evidence on a source above the ceiling together with that source', async () => {
    await rolledBackAsEval(async (tx, pool) => {
      const history = await seedHistory(tx);
      const manager = managerOf(pool, new RecordingSandboxFileSystem());

      const internal = await sandboxOf(tx, manager, { ceiling: 'internal' });
      const confidential = await sandboxOf(tx, manager, { ceiling: 'confidential' });

      expect(await sandboxIds(tx, internal.handle, 'source', 'id')).not.toContain(
        history.aboveCeilingSource,
      );
      expect(await sandboxIds(tx, confidential.handle, 'source', 'id')).toContain(
        history.aboveCeilingSource,
      );
      expect(await sandboxIds(tx, internal.handle, 'source', 'id')).toContain(history.liveSource);
    });
  });

  it('leaves out evidence withdrawn before the instant and keeps evidence withdrawn after it', async () => {
    await rolledBackAsEval(async (tx, pool) => {
      const history = await seedHistory(tx);
      const manager = managerOf(pool, new RecordingSandboxFileSystem());

      const late = await sandboxOf(tx, manager, { asOf: day(20) });
      const early = await sandboxOf(tx, manager, { asOf: day(2) });

      const lateSources = await sandboxIds(tx, late.handle, 'source', 'id');
      const earlySources = await sandboxIds(tx, early.handle, 'source', 'id');
      expect(lateSources).not.toContain(history.withdrawnLaterSource);
      expect(lateSources).not.toContain(history.withdrawnEarlierSource);
      expect(earlySources).toContain(history.withdrawnLaterSource);
      expect(earlySources).toContain(history.withdrawnEarlierSource);
    });
  });

  it('ends the window of a revision where its successor was published', async () => {
    await rolledBackAsEval(async (tx, pool) => {
      const history = await seedHistory(tx);
      const { handle } = await sandboxOf(tx, managerOf(pool, new RecordingSandboxFileSystem()));

      const rows = await sandboxRevisions(tx, handle);

      const original = rows.find((row) => row.revision_id === history.alphaOriginal);
      const revised = rows.find((row) => row.revision_id === history.alphaRevised);
      expect(original?.visible_from.toISOString()).toBe(day(1));
      expect(original?.visible_until?.toISOString()).toBe(day(5));
      expect(revised?.visible_from.toISOString()).toBe(day(5));
      expect(revised?.visible_until).toBeNull();
    });
  });

  it('ends the window of a revision where its changeset was reverted', async () => {
    await rolledBackAsEval(async (tx, pool) => {
      const history = await seedHistory(tx);
      const manager = managerOf(pool, new RecordingSandboxFileSystem());

      const afterRevert = await sandboxOf(tx, manager, { asOf: day(20) });
      const beforeRevert = await sandboxOf(tx, manager, { asOf: day(6) });

      const closed = (await sandboxRevisions(tx, afterRevert.handle)).find(
        (row) => row.revision_id === history.revertedRevision,
      );
      const open = (await sandboxRevisions(tx, beforeRevert.handle)).find(
        (row) => row.revision_id === history.revertedRevision,
      );
      expect(closed?.visible_until?.toISOString()).toBe(day(8));
      expect(open?.visible_until).toBeNull();
    });
  });

  it('places a revision written outside any changeset at its creation time and records its work item', async () => {
    await rolledBackAsEval(async (tx, pool) => {
      const history = await seedHistory(tx);
      const { handle } = await sandboxOf(tx, managerOf(pool, new RecordingSandboxFileSystem()));

      const row = (await sandboxRevisions(tx, handle)).find(
        (candidate) => candidate.revision_id === history.workItemRevision,
      );

      expect(row?.visible_from.toISOString()).toBe(day(10));
      expect(row?.work_item_id).toBe(history.workItemId);
    });
  });

  it('leaves out a revision that did not exist yet at the replay instant', async () => {
    await rolledBackAsEval(async (tx, pool) => {
      const history = await seedHistory(tx);
      const { handle } = await sandboxOf(tx, managerOf(pool, new RecordingSandboxFileSystem()), {
        asOf: day(4),
      });

      const ids = new Set((await sandboxRevisions(tx, handle)).map((row) => row.revision_id));

      expect(ids.has(history.alphaOriginal)).toBe(true);
      expect(ids.has(history.alphaRevised)).toBe(false);
      expect(ids.has(history.workItemRevision)).toBe(false);
    });
  });

  it('copies the stored embeddings of the replayed revisions and no others', async () => {
    await rolledBackAsEval(async (tx, pool) => {
      const history = await seedHistory(tx);
      const { handle } = await sandboxOf(tx, managerOf(pool, new RecordingSandboxFileSystem()));

      const copied = await sandboxIds(tx, handle, 'embedding', 'revision_id');

      expect(copied.sort()).toEqual([history.alphaRevised, history.betaRevision].sort());
    });
  });

  it('reports how many revisions it replayed', async () => {
    await rolledBackAsEval(async (tx, pool) => {
      await seedHistory(tx);
      const manager = managerOf(pool, new RecordingSandboxFileSystem());

      const { handle, revisions } = await sandboxOf(tx, manager);

      expect(revisions).toBe((await sandboxRevisions(tx, handle)).length);
      expect(revisions).toBe(5);
    });
  });

  it('replaces the earlier replay when it runs again', async () => {
    await rolledBackAsEval(async (tx, pool) => {
      await seedHistory(tx);
      const manager = managerOf(pool, new RecordingSandboxFileSystem());
      const { handle, revisions } = await sandboxOf(tx, manager, { asOf: day(20) });

      const again = await manager.replay(tx, handle, day(2), 'internal');

      expect(again.ok).toBe(true);
      expect((await sandboxRevisions(tx, handle)).length).toBeLessThan(revisions);
    });
  });

  it('writes one markdown file per revision and an index into the scratch directory', async () => {
    await rolledBackAsEval(async (tx, pool) => {
      const history = await seedHistory(tx);
      const fs = new RecordingSandboxFileSystem();

      const { handle } = await sandboxOf(tx, managerOf(pool, fs));

      const corpus = `${handle.scratchDir}/corpus`;
      expect(fs.files.get(`${corpus}/${history.alphaRevised}.md`)).toBe('alpha revised wording');
      expect(fs.files.has(`${corpus}/${history.stagedRevision}.md`)).toBe(false);
      const index = JSON.parse(fs.files.get(`${corpus}/index.json`) ?? '[]') as {
        revisionId: string;
        unitKey: string;
      }[];
      expect(index.map((entry) => entry.revisionId)).toContain(history.alphaRevised);
      expect(index.find((entry) => entry.revisionId === history.alphaRevised)?.unitKey).toBe(
        'sandbox/alpha',
      );
    });
  });

  it('refuses to replay with a ceiling that is not a classification or an instant that is not a time', async () => {
    await rolledBackAsEval(async (tx, pool) => {
      const manager = managerOf(pool, new RecordingSandboxFileSystem());
      const { handle } = await sandboxOf(tx, manager);

      const badCeiling = await manager.replay(tx, handle, day(2), 'secret' as Classification);
      const badInstant = await manager.replay(tx, handle, 'never', 'internal');

      expect(badCeiling.ok).toBe(false);
      expect(badInstant.ok).toBe(false);
      if (!badCeiling.ok && !badInstant.ok) {
        expect(badCeiling.error.code).toBe('validation_failed');
        expect(badInstant.error.code).toBe('validation_failed');
      }
    });
  });

  it('drops the schema and removes the scratch directory', async () => {
    await rolledBackAsEval(async (tx, pool) => {
      const fs = new RecordingSandboxFileSystem();
      const manager = managerOf(pool, fs);
      const { handle } = await sandboxOf(tx, manager);

      const dropped = await manager.drop(tx, handle);

      expect(dropped.ok).toBe(true);
      expect(await schemaExists(tx, handle.schema)).toBe(false);
      expect(fs.removed).toEqual([handle.scratchDir]);
    });
  });

  it('accepts a second drop of the same sandbox', async () => {
    await rolledBackAsEval(async (tx, pool) => {
      const manager = managerOf(pool, new RecordingSandboxFileSystem());
      const { handle } = await sandboxOf(tx, manager);
      await manager.drop(tx, handle);

      const again = await manager.drop(tx, handle);

      expect(again.ok).toBe(true);
    });
  });

  it('refuses to drop a handle whose scratch directory is not the one derived from its run id', async () => {
    await rolledBackAsEval(async (tx, pool) => {
      const fs = new RecordingSandboxFileSystem();
      const manager = managerOf(pool, fs);
      const { handle } = await sandboxOf(tx, manager);

      const refused = await manager.drop(tx, { ...handle, scratchDir: '/home/someone' });

      expect(refused.ok).toBe(false);
      if (!refused.ok) {
        expect(refused.error.code).toBe('validation_failed');
      }
      expect(fs.removed).toEqual([]);
      expect(await schemaExists(tx, handle.schema)).toBe(true);
    });
  });

  it('refuses to drop a handle whose schema is not derived from its run id', async () => {
    await rolledBackAsEval(async (tx, pool) => {
      const fs = new RecordingSandboxFileSystem();
      const manager = managerOf(pool, fs);
      const { handle } = await sandboxOf(tx, manager);

      const refused = await manager.drop(tx, { ...handle, schema: 'brain' });

      expect(refused.ok).toBe(false);
      expect(fs.removed).toEqual([]);
      expect(await schemaExists(tx, 'brain')).toBe(true);
    });
  });

  it('drops a committed sandbox after a callback that used it threw', async () => {
    const pool = openEvalTestPool();
    const fs = new RecordingSandboxFileSystem();
    const manager = managerOf(pool, fs);
    try {
      const handle = await pool.uow.run(async (tx) => {
        const created = await manager.create(tx, COMMITTED_RUN_ID);
        if (!created.ok) {
          throw new Error(created.error.message);
        }
        return created.value;
      });

      await expect(
        pool.uow.run(async (tx) => {
          expect(await schemaExists(tx, handle.schema)).toBe(true);
          throw new Error('the question run failed');
        }),
      ).rejects.toThrow('the question run failed');

      const survived = await pool.uow.run((tx) => schemaExists(tx, handle.schema));
      expect(survived).toBe(true);
      const dropped = await pool.uow.run((tx) => manager.drop(tx, handle));
      expect(dropped.ok).toBe(true);
      expect(await pool.uow.run((tx) => schemaExists(tx, handle.schema))).toBe(false);
      expect(fs.removed).toEqual([handle.scratchDir]);
    } finally {
      await pool.uow.run((tx) => manager.drop(tx, handleOf(COMMITTED_RUN_ID.replaceAll('-', ''))));
      await pool.close();
    }
  });

  it('drops the schema of a failed run and keeps the schema of a running run when it sweeps orphans', async () => {
    await rolledBackAsEval(async (tx, pool) => {
      const fs = new RecordingSandboxFileSystem();
      const manager = managerOf(pool, fs);
      const unrecorded = await sandboxOf(tx, manager);
      const failedId = sequentialUuid(LANE);
      const runningId = sequentialUuid(LANE);
      const failed = await manager.create(tx, failedId);
      const running = await manager.create(tx, runningId);
      await sql`
        INSERT INTO eval.run (id, kind, status, params)
        VALUES (${failedId}::uuid, 'full', 'failed', '{}'::jsonb),
               (${runningId}::uuid, 'full', 'running', '{}'::jsonb)
      `.execute(txOf(tx));
      if (!failed.ok || !running.ok) {
        throw new Error('sandbox creation failed');
      }

      const swept = await manager.sweepOrphans(tx);

      expect(swept.ok).toBe(true);
      if (swept.ok) {
        expect(swept.value.dropped).toBeGreaterThanOrEqual(2);
      }
      expect(await schemaExists(tx, failed.value.schema)).toBe(false);
      expect(await schemaExists(tx, unrecorded.handle.schema)).toBe(false);
      expect(await schemaExists(tx, running.value.schema)).toBe(true);
      expect(fs.removed).toContain(failed.value.scratchDir);
      expect(fs.removed).not.toContain(running.value.scratchDir);
    });
  });
});

describe.skipIf(!configured)('PgSandboxCandidatesRepository', () => {
  async function ready(
    tx: EvalTx,
    pool: EvalTestPool,
  ): Promise<{ history: History; handle: SandboxHandle }> {
    const history = await seedHistory(tx);
    const { handle } = await sandboxOf(tx, managerOf(pool, new RecordingSandboxFileSystem()));
    return { history, handle };
  }

  it('serves the revision that was current at the question instant and hides newer ones', async () => {
    await rolledBackAsEval(async (tx, pool) => {
      const { history, handle } = await ready(tx, pool);
      const filters = filtersOf(history.workspaceId);

      const before = await new PgSandboxCandidatesRepository(handle, {
        asOf: day(3),
        workItemId: null,
      }).lexical(tx, queryOf(filters, { lex: ['alpha'] }));
      const after = await new PgSandboxCandidatesRepository(handle, {
        asOf: day(6),
        workItemId: null,
      }).lexical(tx, queryOf(filters, { lex: ['alpha'] }));

      expect(before.ok && before.value.map((hit) => hit.statement)).toEqual([
        'alpha original wording',
      ]);
      expect(after.ok && after.value.map((hit) => hit.statement)).toEqual([
        'alpha revised wording',
      ]);
      expect(after.ok && after.value[0]?.rev).toBe(2);
    });
  });

  it('finds nothing for an instant before the first publication', async () => {
    await rolledBackAsEval(async (tx, pool) => {
      const { history, handle } = await ready(tx, pool);

      const outcome = await new PgSandboxCandidatesRepository(handle, {
        asOf: '2026-02-01T00:00:00.000Z',
        workItemId: null,
      }).lexical(tx, queryOf(filtersOf(history.workspaceId), { lex: ['alpha', 'beta'] }));

      expect(outcome).toEqual({ ok: true, value: [] });
    });
  });

  it('hides a revision written by a run of the question work item and shows it to another question', async () => {
    await rolledBackAsEval(async (tx, pool) => {
      const { history, handle } = await ready(tx, pool);
      const filters = filtersOf(history.workspaceId);
      const asOf = day(15);

      const own = await new PgSandboxCandidatesRepository(handle, {
        asOf,
        workItemId: history.workItemId,
      }).lexical(tx, queryOf(filters, { lex: ['draft'] }));
      const other = await new PgSandboxCandidatesRepository(handle, {
        asOf,
        workItemId: null,
      }).lexical(tx, queryOf(filters, { lex: ['draft'] }));

      expect(own).toEqual({ ok: true, value: [] });
      expect(other.ok && other.value.map((hit) => hit.unitKey)).toEqual(['sandbox/work-item']);
    });
  });

  it('applies the workspace and the ceiling of the query inside the statement', async () => {
    await rolledBackAsEval(async (tx, pool) => {
      const { history, handle } = await ready(tx, pool);
      const foreign = await asOwner(tx, () => seedWorkspace(tx, 'foreign'));
      const repository = new PgSandboxCandidatesRepository(handle, {
        asOf: day(15),
        workItemId: null,
      });

      const otherWorkspace = await repository.lexical(
        tx,
        queryOf(filtersOf(foreign), { lex: ['alpha'] }),
      );
      const aboveCeiling = await repository.lexical(
        tx,
        queryOf(filtersOf(history.workspaceId, 'internal'), {
          lex: ['confidential', 'restricted'],
        }),
      );

      expect(otherWorkspace).toEqual({ ok: true, value: [] });
      expect(aboveCeiling).toEqual({ ok: true, value: [] });
    });
  });

  it('refuses a query whose workspace is not a uuid or whose limit is below one', async () => {
    await rolledBackAsEval(async (tx, pool) => {
      const { history, handle } = await ready(tx, pool);
      const repository = new PgSandboxCandidatesRepository(handle, {
        asOf: day(15),
        workItemId: null,
      });

      const badWorkspace = await repository.lexical(
        tx,
        queryOf(filtersOf('not-a-uuid'), { lex: ['alpha'] }),
      );
      const badLimit = await repository.lexical(tx, {
        ...queryOf(filtersOf(history.workspaceId), { lex: ['alpha'] }),
        limit: 0,
      });

      expect(!badWorkspace.ok && badWorkspace.error.code).toBe('validation_failed');
      expect(!badLimit.ok && badLimit.error.code).toBe('validation_failed');
    });
  });

  it('ranks vector matches by distance and ignores embeddings of revisions that are not yet visible', async () => {
    await rolledBackAsEval(async (tx, pool) => {
      const { history, handle } = await ready(tx, pool);
      const filters = filtersOf(history.workspaceId);
      const options = { embedder: embedderOf([1, 0, 0]), modelProfile: 'seed' };

      const early = await new PgSandboxCandidatesRepository(
        handle,
        { asOf: day(3), workItemId: null },
        options,
      ).semantic(tx, queryOf(filters, { vec: ['anything'] }));
      const late = await new PgSandboxCandidatesRepository(
        handle,
        { asOf: day(6), workItemId: null },
        options,
      ).semantic(tx, queryOf(filters, { vec: ['anything'] }));

      expect(early.ok && early.value.map((hit) => hit.unitKey)).toEqual(['sandbox/beta']);
      expect(late.ok && late.value.map((hit) => hit.unitKey)).toEqual([
        'sandbox/alpha',
        'sandbox/beta',
      ]);
    });
  });

  it('finds no vector matches without an embedding provider', async () => {
    await rolledBackAsEval(async (tx, pool) => {
      const { history, handle } = await ready(tx, pool);

      const outcome = await new PgSandboxCandidatesRepository(handle, {
        asOf: day(6),
        workItemId: null,
      }).semantic(tx, queryOf(filtersOf(history.workspaceId), { vec: ['anything'] }));

      expect(outcome).toEqual({ ok: true, value: [] });
    });
  });

  it('follows relations and degrees only while their window holds the question instant', async () => {
    await rolledBackAsEval(async (tx, pool) => {
      const history = await seedHistory(tx);
      await asOwner(tx, async () => {
        const linking = await seedTimedChangeset(tx, {
          status: 'reverted',
          publishedAt: day(5),
          revertedAt: day(8),
        });
        await seedRelation(tx, {
          from: history.alphaUnit,
          to: history.betaUnit,
          changesetId: linking.id,
        });
      });
      const { handle } = await sandboxOf(tx, managerOf(pool, new RecordingSandboxFileSystem()));
      const filters = filtersOf(history.workspaceId);
      const at = (instant: string): PgSandboxCandidatesRepository =>
        new PgSandboxCandidatesRepository(handle, { asOf: instant, workItemId: null });

      const before = await at(day(4)).relations(tx, [history.alphaUnit], filters);
      const during = await at(day(6)).relations(tx, [history.alphaUnit], filters);
      const after = await at(day(9)).relations(tx, [history.alphaUnit], filters);
      const degreeBefore = await at(day(4)).degrees(tx, [history.alphaUnit, history.betaUnit]);
      const degreeDuring = await at(day(6)).degrees(tx, [history.alphaUnit, history.betaUnit]);

      expect(before).toEqual({ ok: true, value: [] });
      expect(after).toEqual({ ok: true, value: [] });
      expect(during.ok && during.value.map((edge) => [edge.from, edge.to, edge.kind])).toEqual([
        [history.alphaUnit, history.betaUnit, 'supports'],
      ]);
      expect(degreeBefore.ok && [...degreeBefore.value]).toEqual([
        [history.alphaUnit, 0],
        [history.betaUnit, 0],
      ]);
      expect(degreeDuring.ok && [...degreeDuring.value]).toEqual([
        [history.alphaUnit, 1],
        [history.betaUnit, 1],
      ]);
    });
  });

  it('reports the policy state of the units visible at the question instant only', async () => {
    await rolledBackAsEval(async (tx, pool) => {
      const { history, handle } = await ready(tx, pool);
      const repository = new PgSandboxCandidatesRepository(handle, {
        asOf: day(3),
        workItemId: null,
      });

      const states = await repository.policyOf(tx, [history.alphaUnit, history.betaUnit, 'nope']);

      expect(states.ok && [...states.value.keys()].sort()).toEqual(
        [history.alphaUnit, history.betaUnit].sort(),
      );
      expect(states.ok && states.value.get(history.alphaUnit)).toEqual({
        workspaceId: history.workspaceId,
        classification: 'internal',
        unitStatus: 'accepted',
      });
    });
  });
});
