// SPDX-License-Identifier: Apache-2.0
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, beforeAll, afterAll } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const migrationSql = readFileSync(join(here, 'R__metrics_views.sql'), 'utf8');

const ALLOWLIST_VIEWS = [
  'sql_ro_knowledge_units',
  'sql_ro_work_items',
  'sql_ro_runs',
  'sql_ro_prs',
  'sql_ro_reviews',
  'sql_ro_findings',
  'metrics_dor_first_try',
  'metrics_review_rounds',
  'metrics_finding_acceptance',
  'metrics_false_positive_by_lens',
  'metrics_unit_acceptance',
  'metrics_stale_units',
] as const;

const RATIO_METRICS_VIEWS = [
  'metrics_dor_first_try',
  'metrics_finding_acceptance',
  'metrics_false_positive_by_lens',
  'metrics_unit_acceptance',
] as const;

const VIEW_COLUMN_CONTRACT: Record<(typeof ALLOWLIST_VIEWS)[number], readonly string[]> = {
  sql_ro_knowledge_units: [
    'id',
    'workspace_id',
    'key',
    'flavour',
    'status',
    'dok_level',
    'confidence',
    'human_confirmed',
    'classification',
    'half_life',
    'valid_from',
    'valid_to',
    'last_verified_at',
    'created_at',
    'updated_at',
  ],
  sql_ro_work_items: [
    'id',
    'workspace_id',
    'source',
    'origin',
    'imported_via',
    'external_key',
    'flavour',
    'status',
    'intake_substate',
    'repo',
    'priority',
    'created_at',
    'updated_at',
  ],
  sql_ro_runs: [
    'id',
    'work_item_id',
    'workflow_key',
    'workflow_version',
    'status',
    'runner',
    'started_at',
    'finished_at',
    'cost',
    'created_at',
    'updated_at',
  ],
  sql_ro_prs: [
    'id',
    'workspace_id',
    'repo',
    'number',
    'state',
    'ci_state',
    'review_decision',
    'merged_at',
    'synced_at',
  ],
  sql_ro_reviews: [
    'id',
    'pr_id',
    'round',
    'head_sha',
    'policy_version',
    'risk_tier',
    'status',
    'created_at',
    'updated_at',
  ],
  sql_ro_findings: [
    'id',
    'review_id',
    'dimension',
    'severity',
    'path',
    'status',
    'human_verdict',
    'head_sha',
    'policy_version',
    'created_at',
    'updated_at',
  ],
  metrics_dor_first_try: ['workspace_id', 'numerator', 'denominator', 'ratio'],
  metrics_review_rounds: ['workspace_id', 'pr_id', 'rounds'],
  metrics_finding_acceptance: ['workspace_id', 'numerator', 'denominator', 'ratio'],
  metrics_false_positive_by_lens: [
    'workspace_id',
    'dimension',
    'numerator',
    'denominator',
    'ratio',
  ],
  metrics_unit_acceptance: ['workspace_id', 'numerator', 'denominator', 'ratio'],
  metrics_stale_units: ['workspace_id', 'flavour', 'stale_count'],
};

const FORBIDDEN_VIEW_COLUMNS = [
  'author',
  'actor',
  'created_by',
  'decided_by',
  'reviewed_by',
  'answered_by',
  'captured_by',
  'produced_by',
  'approved_by_token',
  'confirmed_by_token',
  'approval_token',
  'approval_id',
  'payload',
  'dossier_json',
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

function viewNamesFromSql(sql: string): string[] {
  return [...sql.matchAll(/CREATE VIEW\s+(?:\w+\.)?(\w+)\s+WITH\s+\(security_barrier\)/g)].map(
    (m) => m[1] ?? '',
  );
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

describe('R__metrics_views.sql static', () => {
  it('header states the read-only allowlist and lists allowlisted view names', () => {
    expect(migrationSql).toMatch(/ambrosio_sql_ro may read only these views/);
    for (const name of ALLOWLIST_VIEWS) {
      expect(migrationSql).toContain(name);
    }
  });

  it('no CREATE ROLE, ALTER ROLE, DROP ROLE or CREATE TABLE', () => {
    expect(migrationSql).not.toMatch(/\bCREATE ROLE\b/i);
    expect(migrationSql).not.toMatch(/\bALTER ROLE\b/i);
    expect(migrationSql).not.toMatch(/\bDROP ROLE\b/i);
    expect(migrationSql).not.toMatch(/\bCREATE TABLE\b/i);
  });

  it('defines exactly twelve security_barrier views without security_invoker', () => {
    const views = viewNamesFromSql(migrationSql);
    expect(new Set(views)).toEqual(new Set(ALLOWLIST_VIEWS));
    expect(views.length).toBe(ALLOWLIST_VIEWS.length);
    expect(migrationSql).not.toMatch(/security_invoker/i);
  });

  it('ratio views use NULLIF on denominator; dor comment names the passed payload key', () => {
    for (const view of RATIO_METRICS_VIEWS) {
      expect(migrationSql).toMatch(new RegExp(`CREATE VIEW public\\.${view}[\\s\\S]*NULLIF`, 'i'));
    }
    expect(migrationSql).toMatch(/payload key 'passed'/);
    expect(migrationSql).toMatch(/ticket\.validated event payload schema/);
    expect(migrationSql).toMatch(/Default chosen: the first validation is the earliest/);
  });

  it('GRANT SELECT trailer follows view definitions and revokes app write on views', () => {
    const lastCreate = migrationSql.lastIndexOf('CREATE VIEW');
    const firstGrant = migrationSql.indexOf('GRANT SELECT ON public.sql_ro_knowledge_units');
    expect(firstGrant).toBeGreaterThan(lastCreate);
    expect(migrationSql).toMatch(
      /REVOKE INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON public\.metrics_stale_units FROM ambrosio_app;/,
    );
  });

  it('knowledge_units view filters classification restricted', () => {
    expect(migrationSql).toMatch(
      /CREATE VIEW public\.sql_ro_knowledge_units[\s\S]*brain\.sql_visible_units\(brain\.current_watermark\(\)\)[\s\S]*WHERE u\.classification <> 'restricted'/,
    );
  });
});

dbDescribe('R__metrics_views.sql database', () => {
  let client: MigrationPgClient;

  beforeAll(async () => {
    if (!dbUrl || !PgClient) return;
    client = new PgClient({ connectionString: dbUrl });
    await client.connect();
  });

  afterAll(async () => {
    await client.end();
  });

  async function withRollback(fn: () => Promise<void>): Promise<void> {
    await client.query('BEGIN');
    try {
      await fn();
    } finally {
      await client.query('ROLLBACK');
    }
  }

  it('view columns match contract and expose no person-level or sensitive columns', async () => {
    for (const view of ALLOWLIST_VIEWS) {
      const rows = (
        await client.query<{ column_name: string }>(
          `SELECT column_name
           FROM information_schema.columns
           WHERE table_schema = 'public' AND table_name = $1
           ORDER BY ordinal_position`,
          [view],
        )
      ).rows;
      const names = rows.map((r) => r.column_name);
      expect(names).toEqual([...VIEW_COLUMN_CONTRACT[view]]);
      for (const forbidden of FORBIDDEN_VIEW_COLUMNS) {
        expect(names).not.toContain(forbidden);
      }
    }
  });

  it('metrics views compute expected numerators, denominators and ratios', async () => {
    await withRollback(async () => {
      const ws = (
        await client.query<{ id: string }>(
          `INSERT INTO brain.workspace (slug, name) VALUES ('m028-dor', 'M028') RETURNING id`,
        )
      ).rows[0]?.id;
      expect(ws).toBeDefined();

      const draftA = '00000000-0000-4000-8000-000000000001';
      const draftB = '00000000-0000-4000-8000-000000000002';

      await client.query(
        `INSERT INTO event (type, aggregate, aggregate_id, payload, actor, occurred_at, workspace_id)
         VALUES
         ('ticket.validated', 'ticket_draft', $1, '{"passed": false}', 'test', now() - interval '2 hours', $3),
         ('ticket.validated', 'ticket_draft', $1, '{"passed": true}', 'test', now() - interval '1 hour', $3),
         ('ticket.validated', 'ticket_draft', $2, '{"passed": true}', 'test', now(), $3)`,
        [draftA, draftB, ws],
      );

      const dor = (
        await client.query<{ numerator: string; denominator: string; ratio: string | null }>(
          `SELECT numerator::text, denominator::text, ratio::text
           FROM metrics_dor_first_try WHERE workspace_id = $1`,
          [ws],
        )
      ).rows[0];
      expect(dor?.numerator).toBe('1');
      expect(dor?.denominator).toBe('2');
      expect(Number(dor?.ratio)).toBeCloseTo(0.5);

      const wi = (
        await client.query<{ id: string }>(
          `INSERT INTO work_item (workspace_id, source, origin, title, status)
           VALUES ($1, 'local', 'local', 't', 'ready') RETURNING id`,
          [ws],
        )
      ).rows[0]?.id;
      const run = (
        await client.query<{ id: string }>(
          `INSERT INTO run (work_item_id, workflow_key, workflow_version, status, runner)
           VALUES ($1, 'wf', '1', 'succeeded', 'manual') RETURNING id`,
          [wi],
        )
      ).rows[0]?.id;
      const pr = (
        await client.query<{ id: string }>(
          `INSERT INTO pr (repo, number, title, author, state, synced_at)
           VALUES ('org/r', 1, 't', 'bot', 'OPEN', now()) RETURNING id`,
        )
      ).rows[0]?.id;
      await client.query(`UPDATE pr SET run_id = $1 WHERE id = $2`, [run, pr]);

      const rev1 = (
        await client.query<{ id: string }>(
          `INSERT INTO review (pr_id, round, head_sha, policy_version)
           VALUES ($1, 1, 'abc', 'p1') RETURNING id`,
          [pr],
        )
      ).rows[0]?.id;
      await client.query(
        `INSERT INTO review (pr_id, round, head_sha, policy_version) VALUES ($1, 3, 'def', 'p1')`,
        [pr],
      );

      const rounds = (
        await client.query<{ rounds: number }>(
          `SELECT rounds FROM metrics_review_rounds WHERE pr_id = $1::bigint`,
          [pr],
        )
      ).rows[0]?.rounds;
      expect(rounds).toBe(3);

      await client.query(
        `INSERT INTO finding (review_id, fingerprint, dimension, severity, head_sha, policy_version, status, human_verdict)
         VALUES
         ($1, 'f1', 'security', 'nit', 'abc', 'p1', 'open', 'accepted'),
         ($1, 'f2', 'security', 'nit', 'abc', 'p1', 'open', NULL),
         ($1, 'f3', 'style', 'nit', 'abc', 'p1', 'open', 'false_positive')`,
        [rev1],
      );

      const acceptance = (
        await client.query<{ numerator: string; denominator: string; ratio: string | null }>(
          `SELECT numerator::text, denominator::text, ratio::text
           FROM metrics_finding_acceptance WHERE workspace_id = $1`,
          [ws],
        )
      ).rows[0];
      expect(acceptance?.numerator).toBe('1');
      expect(acceptance?.denominator).toBe('2');
      expect(Number(acceptance?.ratio)).toBeCloseTo(0.5);

      const fp = (
        await client.query<{ ratio: string | null }>(
          `SELECT ratio::text FROM metrics_false_positive_by_lens
           WHERE workspace_id = $1 AND dimension = 'style'`,
          [ws],
        )
      ).rows[0]?.ratio;
      expect(Number(fp)).toBe(1);

      await client.query(
        `INSERT INTO work.proposal (
           workspace_id, kind, payload, rationale, evidence, produced_by, status, op, payload_hash
         ) VALUES ($1, 'ku_create', '{}', 'r', '[]', 'agent', 'open', 'ADD', $2)`,
        [ws, `sha256:${'a'.repeat(64)}`],
      );
      const unitOpenOnly = (
        await client.query<{ ratio: string | null }>(
          `SELECT ratio::text FROM metrics_unit_acceptance WHERE workspace_id = $1`,
          [ws],
        )
      ).rows[0]?.ratio;
      expect(unitOpenOnly).toBeNull();

      await client.query(
        `INSERT INTO work.proposal (
           workspace_id, kind, payload, rationale, evidence, produced_by, status, decided_by,
           decided_at, op, payload_hash
         ) VALUES ($1, 'ku_create', '{}', 'r', '[]', 'agent', 'accepted', 'human', now(), 'ADD', $2)`,
        [ws, `sha256:${'b'.repeat(64)}`],
      );
      const unitAcc = (
        await client.query<{ numerator: string; denominator: string }>(
          `SELECT numerator::text, denominator::text FROM metrics_unit_acceptance WHERE workspace_id = $1`,
          [ws],
        )
      ).rows[0];
      expect(unitAcc?.numerator).toBe('1');
      expect(unitAcc?.denominator).toBe('1');

      const unitId = (
        await client.query<{ id: string }>(
          `INSERT INTO brain.knowledge_unit (
             workspace_id, key, flavour, status, confidence, classification, half_life, scope,
             effective_classification
           ) VALUES ($1, 'k1', 'core', 'accepted', 'stale', 'internal', 'short', '{}', 'internal')
           RETURNING id`,
          [ws],
        )
      ).rows[0]?.id;
      await client.query(
        `INSERT INTO brain.ku_revision (
           unit_id, rev, schema_id, body, statement, origin, actor, change_kind, review_status
         ) VALUES ($1, 1, 'ambrosio.ku/core@1', '{}', 's', 'human', 'tester', 'create', 'accepted')`,
        [unitId],
      );
      const stale = (
        await client.query<{ stale_count: string }>(
          `SELECT stale_count::text FROM metrics_stale_units WHERE workspace_id = $1 AND flavour = 'core'`,
          [ws],
        )
      ).rows[0]?.stale_count;
      expect(stale).toBe('1');
    });
  });
});
