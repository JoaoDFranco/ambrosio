// SPDX-License-Identifier: Apache-2.0
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, beforeAll, afterAll } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const searchSql = readFileSync(join(here, 'R__brain_visibility_search.sql'), 'utf8');
const grantsSql = readFileSync(join(here, 'R__roles_and_grants.sql'), 'utf8');

const HASH = `sha256:${'b'.repeat(64)}`;
const AS_OF = '2026-06-01T00:00:00Z';

const PLAIN_FUNCTIONS = [
  'search_visible_revisions',
  'search_visible_embeddings',
  'read_visible_revisions',
  'read_visible_evidence',
] as const;

function readDotEnvValue(key: string): string | undefined {
  try {
    const text = readFileSync(join(here, '../../.env'), 'utf8');
    const match = text.match(new RegExp(`^${key}=(.*)$`, 'm'));
    return match?.[1]?.trim();
  } catch {
    return undefined;
  }
}

function migrationTestDatabaseUrl(): string | undefined {
  const configured = process.env.AMBROSIO_TEST_DATABASE_URL;
  if (!configured) return undefined;
  const ownerPassword =
    process.env.AMBROSIO_OWNER_PASSWORD ??
    process.env.FLYWAY_PASSWORD ??
    readDotEnvValue('AMBROSIO_OWNER_PASSWORD');
  if (!ownerPassword) return undefined;
  const url = new URL(configured);
  url.username = 'ambrosio_owner';
  url.password = ownerPassword;
  return url.toString();
}

type MigrationPgClient = {
  connect(): Promise<void>;
  end(): Promise<void>;
  query<T extends Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<{ rows: T[] }>;
};

type MigrationPgClientCtor = new (config: { connectionString: string }) => MigrationPgClient;

function loadPgClient(): MigrationPgClientCtor | null {
  try {
    const require = createRequire(join(here, '../../packages/adapters/package.json'));
    const pg = require('pg') as { Client: MigrationPgClientCtor };
    return pg.Client;
  } catch {
    return null;
  }
}

const configuredTestUrl = process.env.AMBROSIO_TEST_DATABASE_URL;
const PgClient = loadPgClient();
const dbUrl = migrationTestDatabaseUrl();

if (configuredTestUrl) {
  if (!dbUrl) {
    throw new Error(
      'AMBROSIO_TEST_DATABASE_URL is set but ambrosio_owner credentials are missing (AMBROSIO_OWNER_PASSWORD or FLYWAY_PASSWORD)',
    );
  }
  if (!PgClient) {
    throw new Error(
      'AMBROSIO_TEST_DATABASE_URL is set but the pg client module could not be loaded',
    );
  }
}

const dbDescribe = dbUrl && PgClient ? describe : describe.skip;

describe('R__brain_visibility_search.sql static', () => {
  it('defines each reader with a gate variant, a pinned search path and no public execute', () => {
    for (const name of PLAIN_FUNCTIONS) {
      for (const full of [name, `${name}_for_gate`]) {
        expect(searchSql).toMatch(new RegExp(`CREATE OR REPLACE FUNCTION brain\\.${full}\\(`));
        expect(searchSql).toMatch(new RegExp(`REVOKE EXECUTE ON FUNCTION brain\\.${full}\\(`));
      }
    }
    const definers = searchSql.match(/SECURITY DEFINER/g) ?? [];
    const paths = searchSql.match(/SET search_path = pg_catalog, brain, work(, public)?\n/g) ?? [];
    expect(definers.length).toBeGreaterThanOrEqual(9);
    expect(paths.length).toBe(definers.length);
    expect(searchSql).not.toMatch(/\bDROP\b/i);
  });

  it('matches text with the simple configuration and bounds candidates at twenty times the limit', () => {
    expect(searchSql).toContain("websearch_to_tsquery('simple', p_query)");
    expect(searchSql).toContain('LIMIT 20 * coalesce(greatest(p_limit, 0), 0)');
    expect(searchSql).toContain("set_config('pg_trgm.similarity_threshold', '0.3', true)");
  });

  it('grants the plain readers to the read paths and the gate readers to evaluation only', () => {
    const plain = grantsSql.match(
      /GRANT EXECUTE ON FUNCTION\s+brain\.search_visible_revisions\(bigint[\s\S]*?;/,
    );
    const gate = grantsSql.match(
      /GRANT EXECUTE ON FUNCTION\s+brain\.search_visible_revisions_for_gate\([\s\S]*?;/,
    );
    expect(plain?.[0]).toContain('TO ambrosio_ingest, ambrosio_dream, ambrosio_read');
    expect(plain?.[0]).not.toContain('ambrosio_app');
    expect(plain?.[0]).not.toContain('ambrosio_sql_ro');
    expect(gate?.[0]).toMatch(/TO ambrosio_eval;/);
  });
});

dbDescribe('R__brain_visibility_search.sql database', () => {
  let client: MigrationPgClient;
  let counter = 0;

  beforeAll(async () => {
    if (!dbUrl || !PgClient) return;
    client = new PgClient({ connectionString: dbUrl });
    await client.connect();
  });

  afterAll(async () => {
    await client?.end();
  });

  async function withRollback(fn: () => Promise<void>): Promise<void> {
    await client.query('BEGIN');
    try {
      await fn();
    } finally {
      await client.query('ROLLBACK');
    }
  }

  async function expectQueryError(run: () => Promise<unknown>, code: string): Promise<void> {
    await client.query('SAVEPOINT search_test');
    await expect(run()).rejects.toMatchObject({ code });
    await client.query('ROLLBACK TO SAVEPOINT search_test');
  }

  async function asRole<T>(role: string, fn: () => Promise<T>): Promise<T> {
    await client.query(`SET LOCAL ROLE ${role}`);
    try {
      return await fn();
    } finally {
      await client.query('RESET ROLE');
    }
  }

  async function one<T extends Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<T> {
    const { rows } = await client.query<T>(text, values);
    const row = rows[0];
    if (!row) throw new Error(`no row returned by: ${text}`);
    return row;
  }

  async function newWorkspace(): Promise<string> {
    counter += 1;
    return (
      await one<{ id: string }>(
        `INSERT INTO brain.workspace (slug, name) VALUES ($1, 'Test') RETURNING id`,
        [`search-ws-${counter}`],
      )
    ).id;
  }

  interface UnitOptions {
    classification?: string;
    effective?: string | null;
  }

  async function newUnit(workspaceId: string, options: UnitOptions = {}): Promise<string> {
    counter += 1;
    const classification = options.classification ?? 'internal';
    return (
      await one<{ id: string }>(
        `INSERT INTO brain.knowledge_unit (
           workspace_id, key, flavour, status, confidence, classification, half_life, scope,
           effective_classification
         ) VALUES ($1, $2, 'fact', 'accepted', 'inferred', $3, 'medium', '{}', $4)
         RETURNING id`,
        [
          workspaceId,
          `search/unit-${counter}`,
          classification,
          options.effective === undefined ? classification : options.effective,
        ],
      )
    ).id;
  }

  async function newChangeset(
    options: { status?: string; watermark?: number | null; revertWatermark?: number | null } = {},
  ): Promise<string> {
    const status = options.status ?? 'staged';
    return (
      await one<{ id: string }>(
        `INSERT INTO brain.changeset (
           batch_hash, proposal_ids, status, staged_by, gate_verdict, watermark, revert_watermark,
           reverted_at, published_at
         ) VALUES (
           $1, ARRAY[gen_random_uuid()], $2, 'tester',
           CASE WHEN $2 IN ('published', 'reverted') THEN 'pass' END, $3, $4,
           CASE WHEN $2 = 'reverted' THEN now() END,
           CASE WHEN $2 IN ('published', 'reverted') THEN now() END
         ) RETURNING id`,
        [HASH, status, options.watermark ?? null, options.revertWatermark ?? null],
      )
    ).id;
  }

  interface RevisionOptions {
    changesetId?: string | null;
    restoresChangesetId?: string | null;
    unitStatus?: string;
    statement?: string;
    validFrom?: string | null;
    validTo?: string | null;
    changeKind?: string;
  }

  async function newRevision(
    unitId: string,
    rev: number,
    options: RevisionOptions = {},
  ): Promise<string> {
    return (
      await one<{ id: string }>(
        `INSERT INTO brain.ku_revision (
           unit_id, rev, schema_id, body, statement, origin, actor, change_kind, review_status,
           changeset_id, restores_changeset_id, unit_status, valid_from, valid_to
         ) VALUES ($1, $2, 'ambrosio.ku/fact@1', '{}', $3, 'human', 'tester', $4, 'accepted',
                   $5, $6, $7, $8, $9)
         RETURNING id`,
        [
          unitId,
          rev,
          options.statement ?? `statement ${rev}`,
          options.changeKind ?? (rev === 1 ? 'create' : 'edit'),
          options.changesetId ?? null,
          options.restoresChangesetId ?? null,
          options.unitStatus ?? 'accepted',
          options.validFrom ?? null,
          options.validTo ?? null,
        ],
      )
    ).id;
  }

  async function newSource(workspaceId: string, classification: string): Promise<string> {
    counter += 1;
    const stored = classification === 'restricted' ? 'confidential' : classification;
    const id = (
      await one<{ id: string }>(
        `INSERT INTO work.source (
           workspace_id, kind, content_hash, origin, classification, captured_at, captured_by,
           origin_key, authority_class
         ) VALUES ($1, 'note', $2, 'human', $3, now(), 'tester', 'src:' || $2::text, 'document')
         RETURNING id`,
        [workspaceId, `search-hash-${counter}`, stored],
      )
    ).id;
    if (classification === 'restricted') {
      await client.query(
        `INSERT INTO work.source_event (source_id, source_key, kind, actor, new_classification, reason)
         VALUES ($1, $2, 'reclassified', 'tester', 'restricted', 'test')`,
        [id, `search-hash-${counter}`],
      );
    }
    return id;
  }

  async function newEvidence(revisionId: string, sourceId: string): Promise<string> {
    counter += 1;
    return (
      await one<{ id: string }>(
        `INSERT INTO brain.ku_evidence (revision_id, source_id, locator, stance, source_key)
         VALUES ($1, $2, '{"path":"a"}', 'supports', $3) RETURNING id`,
        [revisionId, sourceId, `search-key-${counter}`],
      )
    ).id;
  }

  async function newEmbedding(revisionId: string, model: string, vector: number[]): Promise<void> {
    await client.query(
      `INSERT INTO public.ku_embedding (revision_id, model, content_hash, embedding)
       VALUES ($1, $2, 'h', $3::vector)`,
      [revisionId, model, `[${vector.join(',')}]`],
    );
  }

  async function lexical(
    watermark: number,
    query: string,
    ceiling: string | null = 'internal',
    limit = 10,
    asOf = AS_OF,
  ): Promise<string[]> {
    const { rows } = await client.query<{ unit_id: string }>(
      `SELECT unit_id FROM brain.search_visible_revisions($1, $2, $3, $4, $5)`,
      [watermark, asOf, query, ceiling, limit],
    );
    return rows.map((r) => r.unit_id);
  }

  async function semantic(
    watermark: number,
    model: string,
    vector: number[],
    ceiling: string | null = 'internal',
    limit = 10,
    asOf = AS_OF,
  ): Promise<string[]> {
    const { rows } = await client.query<{ unit_id: string }>(
      `SELECT unit_id FROM brain.search_visible_embeddings($1, $2, $3, $4::vector, $5, $6)`,
      [watermark, asOf, model, `[${vector.join(',')}]`, ceiling, limit],
    );
    return rows.map((r) => r.unit_id);
  }

  it('lexical search is pinned to the watermark and ignores a later deprecation', async () => {
    await withRollback(async () => {
      const unit = await newUnit(await newWorkspace());
      const first = await newChangeset({ status: 'published', watermark: 50_100 });
      await newRevision(unit, 1, { changesetId: first, statement: 'quokka habitat notes' });
      const later = await newChangeset({ status: 'published', watermark: 50_200 });
      await newRevision(unit, 2, {
        changesetId: later,
        statement: 'quokka habitat notes',
        unitStatus: 'deprecated',
      });
      expect(await lexical(50_150, 'quokka')).toEqual([unit]);
      expect(await lexical(50_250, 'quokka')).toEqual([]);
    });
  });

  it('lexical search never returns a staged revision and hides a reverted one after its revert', async () => {
    await withRollback(async () => {
      const ws = await newWorkspace();
      const staged = await newUnit(ws);
      const reverted = await newUnit(ws);
      const stagedSet = await newChangeset();
      const revertedSet = await newChangeset({
        status: 'reverted',
        watermark: 51_100,
        revertWatermark: 51_200,
      });
      await newRevision(staged, 1, { changesetId: stagedSet, statement: 'wombat burrow' });
      await newRevision(reverted, 1, { changesetId: revertedSet, statement: 'wombat burrow' });
      expect(await lexical(51_150, 'wombat')).toEqual([reverted]);
      expect(await lexical(51_300, 'wombat')).toEqual([]);
    });
  });

  it('lexical search drops restricted units and everything above the ceiling', async () => {
    await withRollback(async () => {
      const ws = await newWorkspace();
      const published = await newChangeset({ status: 'published', watermark: 52_100 });
      const units: Record<string, string> = {};
      for (const level of ['public', 'internal', 'confidential', 'restricted']) {
        const unit = await newUnit(ws, { classification: level });
        await newRevision(unit, 1, { changesetId: published, statement: 'axolotl tank' });
        units[level] = unit;
      }
      const internal = await lexical(52_100, 'axolotl', 'internal');
      expect(internal.sort()).toEqual([units.public, units.internal].sort());
      const confidential = await lexical(52_100, 'axolotl', 'confidential');
      expect(confidential).not.toContain(units.restricted);
      expect(confidential).toContain(units.confidential);
      expect(await lexical(52_100, 'axolotl', 'public')).toEqual([units.public]);
    });
  });

  it('a null or unknown ceiling returns nothing from every search and read function', async () => {
    await withRollback(async () => {
      const unit = await newUnit(await newWorkspace());
      const published = await newChangeset({ status: 'published', watermark: 53_100 });
      const revision = await newRevision(unit, 1, {
        changesetId: published,
        statement: 'pangolin scales',
      });
      await newEmbedding(revision, 'model-null', [1, 0, 0]);
      expect(await lexical(53_100, 'pangolin', null)).toEqual([]);
      expect(await lexical(53_100, 'pangolin', 'secret')).toEqual([]);
      expect(await semantic(53_100, 'model-null', [1, 0, 0], null)).toEqual([]);
      const read = await client.query(`SELECT * FROM brain.read_visible_revisions($1, $2, $3)`, [
        53_100,
        [unit],
        null,
      ]);
      expect(read.rows).toEqual([]);
      const evidence = await client.query(`SELECT * FROM brain.read_visible_evidence($1, $2, $3)`, [
        53_100,
        [unit],
        null,
      ]);
      expect(evidence.rows).toEqual([]);
    });
  });

  it('lexical search honours the validity window of the served revision', async () => {
    await withRollback(async () => {
      const ws = await newWorkspace();
      const published = await newChangeset({ status: 'published', watermark: 54_100 });
      const open = await newUnit(ws);
      const past = await newUnit(ws);
      const future = await newUnit(ws);
      await newRevision(open, 1, { changesetId: published, statement: 'okapi stripes' });
      await newRevision(past, 1, {
        changesetId: published,
        statement: 'okapi stripes',
        validFrom: '2020-01-01T00:00:00Z',
        validTo: '2021-01-01T00:00:00Z',
      });
      await newRevision(future, 1, {
        changesetId: published,
        statement: 'okapi stripes',
        validFrom: '2030-01-01T00:00:00Z',
      });
      expect(await lexical(54_100, 'okapi')).toEqual([open]);
      expect(await lexical(54_100, 'okapi', 'internal', 10, '2020-06-01T00:00:00Z')).toContain(
        past,
      );
      expect(await lexical(54_100, 'okapi', 'internal', 10, '2031-01-01T00:00:00Z')).toContain(
        future,
      );
    });
  });

  it('deprecated top matches never use up the candidate bound', async () => {
    await withRollback(async () => {
      const ws = await newWorkspace();
      const published = await newChangeset({ status: 'published', watermark: 55_100 });
      const live = await newUnit(ws);
      await newRevision(live, 1, {
        changesetId: published,
        statement: 'tapir snout and a number of unrelated filler words around it',
      });
      for (let i = 0; i < 25; i += 1) {
        const dead = await newUnit(ws);
        await newRevision(dead, 1, {
          changesetId: published,
          statement: 'tapir',
          unitStatus: 'deprecated',
        });
      }
      expect(await lexical(55_100, 'tapir', 'internal', 1)).toEqual([live]);
    });
  });

  it('a lexical query uses the simple configuration and a trigram-only match still qualifies', async () => {
    await withRollback(async () => {
      const ws = await newWorkspace();
      const published = await newChangeset({ status: 'published', watermark: 56_100 });
      const stemmed = await newUnit(ws);
      const typo = await newUnit(ws);
      await newRevision(stemmed, 1, { changesetId: published, statement: 'running tasks' });
      await newRevision(typo, 1, { changesetId: published, statement: 'authentication flow' });
      expect(await lexical(56_100, 'run')).not.toContain(stemmed);
      expect(await lexical(56_100, 'running')).toContain(stemmed);
      const rows = (
        await client.query<{ unit_id: string; lexical_rank: number; trigram_similarity: number }>(
          `SELECT unit_id, lexical_rank, trigram_similarity
           FROM brain.search_visible_revisions($1, $2, $3, 'internal', 10)`,
          [56_100, AS_OF, 'authentcation'],
        )
      ).rows;
      const hit = rows.find((r) => r.unit_id === typo);
      expect(hit?.lexical_rank).toBe(0);
      expect(hit?.trigram_similarity).toBeGreaterThanOrEqual(0.3);
    });
  });

  it('a pinned run across a revert refuses a revision whose evidence is above the ceiling', async () => {
    await withRollback(async () => {
      const ws = await newWorkspace();
      const unit = await newUnit(ws, { classification: 'internal' });
      const base = await newChangeset({ status: 'published', watermark: 57_100 });
      await newRevision(unit, 1, { changesetId: base, statement: 'ibex horns plain' });
      const risky = await newChangeset({
        status: 'reverted',
        watermark: 57_200,
        revertWatermark: 57_400,
      });
      const riskyRevision = await newRevision(unit, 2, {
        changesetId: risky,
        statement: 'ibex horns secret',
      });
      await newEvidence(riskyRevision, await newSource(ws, 'restricted'));
      const restoring = await newChangeset({
        status: 'published',
        watermark: 57_400,
      });
      await newRevision(unit, 3, {
        changesetId: restoring,
        restoresChangesetId: risky,
        statement: 'ibex horns plain',
        changeKind: 'restore',
      });

      expect(await lexical(57_300, 'ibex')).toEqual([]);
      const read = await client.query<{ rev: number }>(
        `SELECT rev FROM brain.read_visible_revisions($1, $2, 'internal') ORDER BY rev`,
        [57_300, [unit]],
      );
      expect(read.rows.map((r) => r.rev)).toEqual([1]);
      const evidence = await client.query(
        `SELECT * FROM brain.read_visible_evidence($1, $2, 'internal')`,
        [57_300, [unit]],
      );
      expect(evidence.rows).toEqual([]);
      expect(await lexical(57_300, 'ibex', 'restricted')).toEqual([]);
    });
  });

  it('semantic search keeps vectors of different sizes and models apart', async () => {
    await withRollback(async () => {
      const ws = await newWorkspace();
      const published = await newChangeset({ status: 'published', watermark: 58_100 });
      const small = await newUnit(ws);
      const large = await newUnit(ws);
      const other = await newUnit(ws);
      const smallRevision = await newRevision(small, 1, { changesetId: published });
      const largeRevision = await newRevision(large, 1, { changesetId: published });
      const otherRevision = await newRevision(other, 1, { changesetId: published });
      await newEmbedding(smallRevision, 'size-model', [1, 0, 0]);
      await newEmbedding(largeRevision, 'size-model', [1, 0, 0, 0, 0]);
      await newEmbedding(otherRevision, 'other-model', [1, 0, 0]);
      expect(await semantic(58_100, 'size-model', [1, 0, 0])).toEqual([small]);
      expect(await semantic(58_100, 'size-model', [1, 0, 0, 0, 0])).toEqual([large]);
      expect(await semantic(58_100, 'other-model', [0, 1, 0])).toEqual([other]);
    });
  });

  it('semantic search orders by cosine distance and serves only the latest visible revision', async () => {
    await withRollback(async () => {
      const ws = await newWorkspace();
      const first = await newChangeset({ status: 'published', watermark: 59_100 });
      const second = await newChangeset({ status: 'published', watermark: 59_200 });
      const near = await newUnit(ws);
      const far = await newUnit(ws);
      const nearRev1 = await newRevision(near, 1, { changesetId: first });
      const nearRev2 = await newRevision(near, 2, { changesetId: second });
      const farRev = await newRevision(far, 1, { changesetId: first });
      await newEmbedding(nearRev1, 'order-model', [0, 1, 0]);
      await newEmbedding(nearRev2, 'order-model', [1, 0.1, 0]);
      await newEmbedding(farRev, 'order-model', [0.5, 0.5, 0.5]);
      expect(await semantic(59_300, 'order-model', [1, 0, 0])).toEqual([near, far]);
      expect(await semantic(59_150, 'order-model', [1, 0, 0])).toEqual([far, near]);
      const rows = (
        await client.query<{ unit_id: string; rev: number }>(
          `SELECT unit_id, rev FROM brain.search_visible_embeddings($1, $2, 'order-model', '[1,0,0]'::vector, 'internal', 10)`,
          [59_300, AS_OF],
        )
      ).rows;
      expect(rows.filter((r) => r.unit_id === near)).toEqual([{ unit_id: near, rev: 2 }]);
    });
  });

  it('semantic search applies the ceiling and evidence rank of the served revision', async () => {
    await withRollback(async () => {
      const ws = await newWorkspace();
      const published = await newChangeset({ status: 'published', watermark: 60_100 });
      const quiet = await newUnit(ws);
      const loud = await newUnit(ws);
      const secret = await newUnit(ws, { classification: 'confidential' });
      const quietRevision = await newRevision(quiet, 1, { changesetId: published });
      const loudRevision = await newRevision(loud, 1, { changesetId: published });
      const secretRevision = await newRevision(secret, 1, { changesetId: published });
      await newEvidence(loudRevision, await newSource(ws, 'confidential'));
      for (const revision of [quietRevision, loudRevision, secretRevision]) {
        await newEmbedding(revision, 'ceiling-model', [1, 0]);
      }
      expect(await semantic(60_100, 'ceiling-model', [1, 0])).toEqual([quiet]);
      expect((await semantic(60_100, 'ceiling-model', [1, 0], 'confidential')).sort()).toEqual(
        [quiet, loud, secret].sort(),
      );
    });
  });

  it('semantic search skips deprecated units and revisions outside the validity window', async () => {
    await withRollback(async () => {
      const ws = await newWorkspace();
      const published = await newChangeset({ status: 'published', watermark: 61_100 });
      const live = await newUnit(ws);
      const deprecated = await newUnit(ws);
      const expired = await newUnit(ws);
      const liveRevision = await newRevision(live, 1, { changesetId: published });
      const deprecatedRevision = await newRevision(deprecated, 1, {
        changesetId: published,
        unitStatus: 'deprecated',
      });
      const expiredRevision = await newRevision(expired, 1, {
        changesetId: published,
        validTo: '2021-01-01T00:00:00Z',
      });
      for (const revision of [liveRevision, deprecatedRevision, expiredRevision]) {
        await newEmbedding(revision, 'window-model', [1, 0]);
      }
      expect(await semantic(61_100, 'window-model', [1, 0])).toEqual([live]);
    });
  });

  it('the bulk readers return the visible revisions and live evidence of the listed units across a revert', async () => {
    await withRollback(async () => {
      const ws = await newWorkspace();
      const unit = await newUnit(ws);
      const other = await newUnit(ws);
      const base = await newChangeset({ status: 'published', watermark: 62_100 });
      const reverted = await newChangeset({
        status: 'reverted',
        watermark: 62_200,
        revertWatermark: 62_400,
      });
      const restoring = await newChangeset({ status: 'published', watermark: 62_400 });
      const r1 = await newRevision(unit, 1, { changesetId: base });
      const r2 = await newRevision(unit, 2, { changesetId: reverted });
      const r3 = await newRevision(unit, 3, {
        changesetId: restoring,
        restoresChangesetId: reverted,
        changeKind: 'restore',
      });
      await newRevision(other, 1, { changesetId: base });
      const source = await newSource(ws, 'internal');
      const live = await newEvidence(r1, source);
      const withdrawn = await newEvidence(r1, source);
      await client.query(`UPDATE brain.ku_evidence SET withdrawn_at = now() WHERE id = $1`, [
        withdrawn,
      ]);
      await newEvidence(r2, source);

      const revisionsAt = async (watermark: number): Promise<string[]> =>
        (
          await client.query<{ id: string }>(
            `SELECT id FROM brain.read_visible_revisions($1, $2, 'internal') ORDER BY rev`,
            [watermark, [unit]],
          )
        ).rows.map((r) => r.id);
      expect(await revisionsAt(62_300)).toEqual([r1, r2]);
      expect(await revisionsAt(62_500)).toEqual([r1, r3]);

      const evidenceAt = async (watermark: number): Promise<string[]> =>
        (
          await client.query<{ id: string }>(
            `SELECT id FROM brain.read_visible_evidence($1, $2, 'internal')`,
            [watermark, [unit]],
          )
        ).rows.map((r) => r.id);
      expect(await evidenceAt(62_500)).toEqual([live]);
      expect((await evidenceAt(62_300)).length).toBe(2);

      const reference = (
        await client.query<{ id: string }>(
          `SELECT id FROM brain.visible_revisions($1) WHERE unit_id = $2 ORDER BY rev`,
          [62_500, unit],
        )
      ).rows.map((r) => r.id);
      expect(await revisionsAt(62_500)).toEqual(reference);
    });
  });

  it('the gate readers add the staged changeset for evaluation and are closed to readers', async () => {
    await withRollback(async () => {
      const ws = await newWorkspace();
      const unit = await newUnit(ws);
      const base = await newChangeset({ status: 'published', watermark: 63_100 });
      await newRevision(unit, 1, { changesetId: base, statement: 'dugong meadow' });
      const staged = await newChangeset();
      const stagedRevision = await newRevision(unit, 2, {
        changesetId: staged,
        statement: 'dugong lagoon',
      });
      const stagedOnly = await newUnit(ws);
      await newRevision(stagedOnly, 1, { changesetId: staged, statement: 'dugong reef' });

      await asRole('ambrosio_eval', async () => {
        const staging = (
          await client.query<{ unit_id: string; revision_id: string }>(
            `SELECT unit_id, revision_id
             FROM brain.search_visible_revisions_for_gate($1, 63100, $2, 'lagoon', 'internal', 10)`,
            [staged, AS_OF],
          )
        ).rows;
        expect(staging).toEqual([{ unit_id: unit, revision_id: stagedRevision }]);
        const published = (
          await client.query<{ unit_id: string }>(
            `SELECT unit_id
             FROM brain.search_visible_revisions_for_gate(NULL, 63100, $1, 'dugong', 'internal', 10)`,
            [AS_OF],
          )
        ).rows;
        expect(published.map((r) => r.unit_id)).toEqual([unit]);
        const all = (
          await client.query<{ unit_id: string }>(
            `SELECT unit_id
             FROM brain.search_visible_revisions_for_gate($1, 63100, $2, 'dugong', 'internal', 10)`,
            [staged, AS_OF],
          )
        ).rows;
        expect(all.map((r) => r.unit_id).sort()).toEqual([unit, stagedOnly].sort());
        const read = (
          await client.query<{ rev: number }>(
            `SELECT rev FROM brain.read_visible_revisions_for_gate($1, 63100, $2, 'internal') ORDER BY rev`,
            [staged, [unit]],
          )
        ).rows;
        expect(read.map((r) => r.rev)).toEqual([1, 2]);
        const plainRead = (
          await client.query<{ rev: number }>(
            `SELECT rev FROM brain.read_visible_revisions_for_gate(NULL, 63100, $1, 'internal')`,
            [[unit]],
          )
        ).rows;
        expect(plainRead.map((r) => r.rev)).toEqual([1]);
      });

      for (const call of [
        `SELECT * FROM brain.search_visible_revisions_for_gate($1, 63100, $2, 'dugong', 'internal', 10)`,
        `SELECT * FROM brain.read_visible_revisions_for_gate($1, 63100, ARRAY[]::uuid[], 'internal')`,
        `SELECT * FROM brain.read_visible_evidence_for_gate($1, 63100, ARRAY[]::uuid[], 'internal')`,
      ]) {
        await asRole('ambrosio_read', async () => {
          await expectQueryError(
            () => client.query(call, call.includes('$2') ? [staged, AS_OF] : [staged]),
            '42501',
          );
        });
      }
      await asRole('ambrosio_read', async () => {
        await expectQueryError(
          () =>
            client.query(
              `SELECT * FROM brain.search_visible_embeddings_for_gate($1, 63100, $2, 'm', '[1,0]'::vector, 'internal', 10)`,
              [staged, AS_OF],
            ),
          '42501',
        );
      });
    });
  });

  it('a staged revision with evidence above the ceiling is excluded from the gate readers', async () => {
    await withRollback(async () => {
      const ws = await newWorkspace();
      const unit = await newUnit(ws);
      const staged = await newChangeset();
      const revision = await newRevision(unit, 1, {
        changesetId: staged,
        statement: 'numbat termite hunt',
      });
      await newEvidence(revision, await newSource(ws, 'restricted'));
      await newEmbedding(revision, 'gate-model', [1, 0]);
      await asRole('ambrosio_eval', async () => {
        const search = await client.query(
          `SELECT * FROM brain.search_visible_revisions_for_gate($1, 64100, $2, 'numbat', 'internal', 10)`,
          [staged, AS_OF],
        );
        expect(search.rows).toEqual([]);
        const embeddings = await client.query(
          `SELECT * FROM brain.search_visible_embeddings_for_gate($1, 64100, $2, 'gate-model', '[1,0]'::vector, 'internal', 10)`,
          [staged, AS_OF],
        );
        expect(embeddings.rows).toEqual([]);
        const read = await client.query(
          `SELECT * FROM brain.read_visible_revisions_for_gate($1, 64100, $2, 'internal')`,
          [staged, [unit]],
        );
        expect(read.rows).toEqual([]);
        const evidence = await client.query(
          `SELECT * FROM brain.read_visible_evidence_for_gate($1, 64100, $2, 'internal')`,
          [staged, [unit]],
        );
        expect(evidence.rows).toEqual([]);
        const restrictedCeiling = await client.query(
          `SELECT * FROM brain.search_visible_revisions_for_gate($1, 64100, $2, 'numbat', 'restricted', 10)`,
          [staged, AS_OF],
        );
        expect(restrictedCeiling.rows).toEqual([]);
      });
    });
  });

  it('semantic search returns nothing for a restricted ceiling and the gate variant adds only the staged changeset', async () => {
    await withRollback(async () => {
      const ws = await newWorkspace();
      const unit = await newUnit(ws);
      const base = await newChangeset({ status: 'published', watermark: 64_500 });
      const baseRevision = await newRevision(unit, 1, { changesetId: base });
      await newEmbedding(baseRevision, 'gate-model', [1, 0, 0]);
      const staged = await newChangeset();
      const stagedOnly = await newUnit(ws);
      const stagedRevision = await newRevision(stagedOnly, 1, { changesetId: staged });
      await newEmbedding(stagedRevision, 'gate-model', [0.9, 0.1, 0]);

      expect(await semantic(64_500, 'gate-model', [1, 0, 0], 'restricted')).toEqual([]);
      expect(await semantic(64_500, 'gate-model', [1, 0, 0], 'confidential')).toEqual([unit]);

      await asRole('ambrosio_eval', async () => {
        const gateSearch = async (changeset: string | null, ceiling: string): Promise<string[]> =>
          (
            await client.query<{ unit_id: string }>(
              `SELECT unit_id FROM brain.search_visible_embeddings_for_gate(
                 $1, 64500, $2, 'gate-model', '[1,0,0]'::vector, $3, 10)`,
              [changeset, AS_OF, ceiling],
            )
          ).rows.map((r) => r.unit_id);
        expect(await gateSearch(staged, 'internal')).toEqual([unit, stagedOnly]);
        expect(await gateSearch(null, 'internal')).toEqual([unit]);
        expect(await gateSearch(staged, 'restricted')).toEqual([]);
        expect(await gateSearch(staged, 'secret')).toEqual([]);
      });
    });
  });

  it('semantic search returns nothing when the limit is zero or the model has no vectors', async () => {
    await withRollback(async () => {
      const ws = await newWorkspace();
      const unit = await newUnit(ws);
      const published = await newChangeset({ status: 'published', watermark: 64_600 });
      const revision = await newRevision(unit, 1, { changesetId: published });
      await newEmbedding(revision, 'present-model', [1, 0]);
      expect(await semantic(64_600, 'present-model', [1, 0], 'internal', 0)).toEqual([]);
      expect(await semantic(64_600, 'absent-model', [1, 0])).toEqual([]);
      expect(await semantic(64_600, 'present-model', [1, 0])).toEqual([unit]);
    });
  });

  it('read paths may execute the plain readers and the application role may not', async () => {
    const allowed = [
      'ambrosio_ingest',
      'ambrosio_dream',
      'ambrosio_read',
      'ambrosio_eval',
      'ambrosio_meta',
      'ambrosio_review',
    ];
    const denied = ['ambrosio_app', 'ambrosio_sql_ro', 'ambrosio_privacy'];
    const signature = 'brain.search_visible_revisions(bigint, timestamptz, text, text, int)';
    for (const role of allowed) {
      const row = await one<{ ok: boolean }>(
        `SELECT has_function_privilege($1, $2, 'EXECUTE') AS ok`,
        [role, signature],
      );
      expect(row.ok, role).toBe(true);
    }
    for (const role of denied) {
      const row = await one<{ ok: boolean }>(
        `SELECT has_function_privilege($1, $2, 'EXECUTE') AS ok`,
        [role, signature],
      );
      expect(row.ok, role).toBe(false);
    }
    const gate = await one<{ eval: boolean; read: boolean }>(
      `SELECT
         has_function_privilege('ambrosio_eval', 'brain.read_visible_evidence_for_gate(uuid, bigint, uuid[], text)', 'EXECUTE') AS eval,
         has_function_privilege('ambrosio_read', 'brain.read_visible_evidence_for_gate(uuid, bigint, uuid[], text)', 'EXECUTE') AS read`,
    );
    expect(gate).toEqual({ eval: true, read: false });
  });

  it('the application role writes the retrieval cache and pack use while retrieval cannot', async () => {
    const checks = await one<Record<string, boolean>>(
      `SELECT
         has_table_privilege('ambrosio_app', 'public.retrieval_cache', 'INSERT') AS app_cache_insert,
         has_table_privilege('ambrosio_app', 'public.retrieval_cache', 'DELETE') AS app_cache_delete,
         has_table_privilege('ambrosio_app', 'work.pack_use', 'INSERT') AS app_pack_insert,
         has_table_privilege('ambrosio_read', 'public.retrieval_cache', 'INSERT') AS read_cache_insert,
         has_table_privilege('ambrosio_read', 'work.pack_use', 'INSERT') AS read_pack_insert`,
    );
    expect(checks).toEqual({
      app_cache_insert: true,
      app_cache_delete: true,
      app_pack_insert: true,
      read_cache_insert: false,
      read_pack_insert: false,
    });
  });

  it('restores the trigram threshold after a lexical search call', async () => {
    await withRollback(async () => {
      await client.query(`SELECT set_config('pg_trgm.similarity_threshold', '0.7', true)`);
      await client.query(
        `SELECT * FROM brain.search_visible_revisions(1, $1, 'anything', 'internal', 1)`,
        [AS_OF],
      );
      const row = await one<{ value: string }>(
        `SELECT current_setting('pg_trgm.similarity_threshold') AS value`,
      );
      expect(Number(row.value)).toBeCloseTo(0.7, 5);
    });
  });
});

dbDescribe('R__brain_visibility_search.sql performance', () => {
  let client: MigrationPgClient;

  beforeAll(async () => {
    if (!dbUrl || !PgClient) return;
    client = new PgClient({ connectionString: dbUrl });
    await client.connect();
  });

  afterAll(async () => {
    await client?.end();
  });

  async function timed<T>(run: () => Promise<T>): Promise<{ value: T; ms: number }> {
    const started = performance.now();
    const value = await run();
    return { value, ms: performance.now() - started };
  }

  async function seed(units: number, revisionsPerUnit: number, dims: number): Promise<void> {
    await client.query(
      `INSERT INTO brain.workspace (slug, name) VALUES ('search-perf-ws', 'Perf')`,
    );
    await client.query(
      `INSERT INTO brain.knowledge_unit (
         workspace_id, key, flavour, status, confidence, classification, half_life, scope,
         effective_classification
       )
       SELECT w.id, 'perf/unit-' || g, 'fact', 'accepted', 'inferred', 'internal', 'medium', '{}',
              'internal'
       FROM brain.workspace w, generate_series(1, $1::int) g
       WHERE w.slug = 'search-perf-ws'`,
      [units],
    );
    await client.query(
      `INSERT INTO brain.ku_revision (
         unit_id, rev, schema_id, body, statement, origin, actor, change_kind, review_status
       )
       SELECT u.id, r, 'ambrosio.ku/fact@1', '{}',
              'note ' || left(md5((abs(hashtext(u.key)) % 500)::text), 8) || ' ' || left(md5(u.key || r::text), 8),
              'human', 'tester', CASE WHEN r = 1 THEN 'create' ELSE 'edit' END, 'accepted'
       FROM brain.knowledge_unit u, generate_series(1, $1::int) r
       WHERE u.key LIKE 'perf/unit-%'`,
      [revisionsPerUnit],
    );
    await client.query(
      `INSERT INTO public.ku_embedding (revision_id, model, content_hash, embedding)
       SELECT r.id, 'perf-model', 'h',
              (SELECT array_agg(random()::real) FROM generate_series(1, $1::int))::vector
       FROM brain.ku_revision r
       JOIN brain.knowledge_unit u ON u.id = r.unit_id
       WHERE u.key LIKE 'perf/unit-%' AND r.rev = $2::int`,
      [dims, revisionsPerUnit],
    );
    await client.query('ANALYZE brain.ku_revision');
    await client.query('ANALYZE brain.knowledge_unit');
    await client.query('ANALYZE public.ku_embedding');
  }

  it('searches a large store within the latency budgets and reads a unit batch through an index', async () => {
    await client.query('BEGIN');
    try {
      await seed(50_000, 4, 32);
      const vector = `[${Array.from({ length: 32 }, () => 0.5).join(',')}]`;

      const semantic = await timed(() =>
        client.query(
          `SELECT * FROM brain.search_visible_embeddings(0, now(), 'perf-model', $1::vector, 'internal', 20)`,
          [vector],
        ),
      );
      expect(semantic.value.rows.length).toBe(20);
      expect(semantic.ms).toBeLessThan(500);

      const term = (await one(client, `SELECT left(md5('7'), 8) AS term`)).term;
      const lexical = await timed(() =>
        client.query(`SELECT * FROM brain.search_visible_revisions(0, now(), $1, 'internal', 20)`, [
          term,
        ]),
      );
      expect(lexical.value.rows.length).toBe(20);
      expect(lexical.ms).toBeLessThan(200);

      const sample = (
        await client.query<{ id: string }>(
          `SELECT id FROM brain.knowledge_unit WHERE key LIKE 'perf/unit-%' ORDER BY key LIMIT 200`,
        )
      ).rows.map((r) => r.id);
      const read = await client.query<{ id: string }>(
        `SELECT id FROM brain.read_visible_revisions(0, $1, 'internal') ORDER BY id`,
        [sample],
      );
      const reference = await client.query<{ id: string }>(
        `SELECT id FROM brain.visible_revisions(0) WHERE unit_id = ANY ($1) ORDER BY id`,
        [sample],
      );
      expect(read.rows).toEqual(reference.rows);
      expect(read.rows.length).toBe(800);

      const body = await one(
        client,
        `SELECT prosrc FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'brain' AND p.proname = 'read_visible_revisions'`,
      );
      const inlined = String(body.prosrc)
        .replaceAll('p_watermark', '$1::bigint')
        .replaceAll('p_unit_ids', '$2::uuid[]')
        .replaceAll('p_ceiling', '$3::text');
      const plan = await client.query<{ 'QUERY PLAN': string }>(`EXPLAIN (COSTS OFF) ${inlined}`, [
        0,
        sample,
        'internal',
      ]);
      const text = plan.rows.map((r) => r['QUERY PLAN']).join('\n');
      expect(text).toMatch(/Index (Only )?Scan|Bitmap Index Scan/);
      expect(text).toMatch(/ku_revision_unit_id_idx|ku_revision_unit_id_rev_key/);
      expect(text).not.toMatch(/Seq Scan on ku_revision/);

      const evidencePlan = await client.query<{ 'QUERY PLAN': string }>(
        `EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF) SELECT * FROM brain.read_visible_evidence(0, $1, 'internal')`,
        [sample],
      );
      expect(evidencePlan.rows.length).toBeGreaterThan(0);

      const singleUnit = await timed(() =>
        client.query(`SELECT * FROM brain.visible_units_of(0, $1)`, [sample.slice(0, 1)]),
      );
      expect(singleUnit.value.rows.length).toBe(1);
      expect(singleUnit.ms).toBeLessThan(10);

      const units = sample.slice(0, 20);
      const unitState = await timed(() =>
        client.query(`SELECT * FROM brain.visible_units_of(0, $1)`, [units]),
      );
      expect(unitState.ms).toBeLessThan(20);

      const sync = await timed(() =>
        client.query(`SELECT brain.sync_unit_state($1::uuid[])`, [units]),
      );
      expect(sync.ms).toBeLessThan(2000);

      const syncPlan = (
        await client.query<{ 'QUERY PLAN': string }>(
          `EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF)
           SELECT 1 FROM brain.knowledge_unit u WHERE u.id = ANY ($1::uuid[]) ORDER BY u.id FOR NO KEY UPDATE`,
          [units],
        )
      ).rows
        .map((r) => r['QUERY PLAN'])
        .join('\n');
      expect(syncPlan).toMatch(/Index (Only )?Scan|Bitmap Index Scan/);
      expect(syncPlan).not.toMatch(/Seq Scan on knowledge_unit/);

      const view = await timed(() =>
        client.query(`SELECT * FROM public.sql_ro_knowledge_units LIMIT 100`),
      );
      expect(view.ms).toBeLessThan(3000);

      const viewPlan = (
        await client.query<{ 'QUERY PLAN': string }>(
          `EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF) SELECT * FROM public.sql_ro_knowledge_units LIMIT 100`,
        )
      ).rows
        .map((r) => r['QUERY PLAN'])
        .join('\n');
      expect(viewPlan).toMatch(/Limit/);
      expect(viewPlan).not.toMatch(/Seq Scan on ku_embedding/);
    } finally {
      await client.query('ROLLBACK');
    }
  }, 180_000);

  async function one(pg: MigrationPgClient, text: string): Promise<Record<string, unknown>> {
    const { rows } = await pg.query<Record<string, unknown>>(text);
    const row = rows[0];
    if (!row) throw new Error(`no row returned by: ${text}`);
    return row;
  }
});
