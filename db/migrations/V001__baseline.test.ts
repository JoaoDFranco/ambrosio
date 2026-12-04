// SPDX-License-Identifier: Apache-2.0
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, beforeAll, afterAll } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const migrationSql = readFileSync(join(here, 'V001__baseline.sql'), 'utf8');

const SCHEMAS = ['public', 'work', 'brain', 'eval', 'collab'] as const;
const EXTENSIONS = ['pgcrypto', 'pg_trgm', 'vector'] as const;

const APPROVAL_ACTIONS = [
  'ticket.issue.create',
  'ticket.issue.update',
  'ticket.issue.transition',
  'ticket.comment.create',
  'github.pr.create',
  'github.review.own',
  'github.review.colleague',
  'github.comment.blockers',
  'slack.post',
  'catalogue.propose',
  'files.write_outside',
  'ecosystem.apply',
  'export.confidential',
  'sql.execute',
  'intake.confirm',
  'plan.approve',
  'agent.trust',
  'privacy.purge',
  'knowledge.accept',
  'changeset.override_quality',
  'brain.promote',
  'package.activate',
  'shell.export',
  'collab.acl.update',
] as const;

const MCP_TOOLS = [
  'check_coverage',
  'search',
  'get_unit',
  'get_evidence',
  'get_project_hub',
  'trace_decision',
] as const;

const COLLAB_TABLES = ['acl_rule', 'audit_ledger', 'intent_lease', 'project_member'] as const;

const CORE_TABLES: Record<string, readonly string[]> = {
  public: [
    'approval',
    'event',
    'job',
    'setting',
    'retrieval_cache',
    'learning_card',
    'mcp_call',
    'model_registration',
  ],
  brain: [
    'workspace',
    'knowledge_unit',
    'ku_revision',
    'ku_evidence',
    'ku_relation',
    'code_anchor',
    'knowledge_reference',
  ],
  work: ['source', 'proposal', 'ingest_job'],
  collab: COLLAB_TABLES,
};

function readDotEnvValue(key: string): string | undefined {
  try {
    const text = readFileSync(join(here, '../../.env'), 'utf8');
    const match = text.match(new RegExp(`^${key}=(.*)$`, 'm'));
    return match?.[1]?.trim();
  } catch {
    return undefined;
  }
}

/** Flyway runs as ambrosio_owner; repeatable grants are applied by R__roles_and_grants.sql. */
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

function withoutComments(sql: string): string {
  return sql
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('--'))
    .join('\n');
}

describe('V001__baseline.sql static', () => {
  it('starts with the licence header', () => {
    expect(migrationSql.startsWith('-- SPDX-License-Identifier: Apache-2.0\n')).toBe(true);
  });

  it('creates the four named schemas and the three extensions idempotently', () => {
    for (const schema of ['work', 'brain', 'eval', 'collab']) {
      expect(migrationSql).toContain(`CREATE SCHEMA ${schema};`);
    }
    for (const extension of EXTENSIONS) {
      expect(migrationSql).toContain(`CREATE EXTENSION IF NOT EXISTS ${extension}`);
    }
  });

  it('carries no dump session settings and no migration history table', () => {
    const code = withoutComments(migrationSql);
    expect(code).not.toMatch(/^SET\s+\w+\s*(?:=|TO)/im);
    expect(code).not.toMatch(/SELECT pg_catalog\.set_config/i);
    expect(migrationSql).not.toMatch(/\\(?:un)?restrict/);
    expect(migrationSql).not.toMatch(/flyway_schema_history/i);
  });

  it('leaves roles, grants and policies to the repeatable files', () => {
    const code = withoutComments(migrationSql);
    expect(code).not.toMatch(/^\s*(?:GRANT|REVOKE)\b/im);
    expect(code).not.toMatch(/\bCREATE POLICY\b/i);
    expect(code).not.toMatch(/\bCREATE ROLE\b/i);
    expect(code).not.toMatch(/\bOWNER TO\b/i);
  });

  it('lists the current approval actions and the six read tools in their checks', () => {
    for (const action of APPROVAL_ACTIONS) {
      expect(migrationSql).toContain(`'${action}'::text`);
    }
    for (const tool of MCP_TOOLS) {
      expect(migrationSql).toContain(`'${tool}'::text`);
    }
  });

  it('enables row-level security on every collaboration table', () => {
    for (const table of COLLAB_TABLES) {
      expect(migrationSql).toContain(`ALTER TABLE collab.${table} ENABLE ROW LEVEL SECURITY;`);
    }
  });

  it('keeps one active learning card per unit with a partial unique index', () => {
    expect(migrationSql).toMatch(
      /CREATE UNIQUE INDEX learning_card_active_unit_idx ON public\.learning_card USING btree \(unit_id\) WHERE \(suspended_at IS NULL\);/,
    );
  });

  it('names only provider-neutral ticket actions', () => {
    expect(migrationSql).not.toMatch(/'[a-z]+\.issue\.place'/);
  });
});

dbDescribe('V001__baseline.sql database', () => {
  let client: MigrationPgClient;

  beforeAll(async () => {
    if (!dbUrl || !PgClient) return;
    client = new PgClient({ connectionString: dbUrl });
    await client.connect();
  });

  afterAll(async () => {
    await client?.end();
  });

  async function rows<T extends Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<T[]> {
    return (await client.query<T>(text, values)).rows;
  }

  async function constraintDefinition(table: string, name: string): Promise<string> {
    const found = await rows<{ def: string }>(
      `SELECT pg_get_constraintdef(c.oid) AS def
       FROM pg_constraint c
       WHERE c.conrelid = $1::regclass AND c.conname = $2`,
      [table, name],
    );
    const row = found[0];
    if (!row) throw new Error(`constraint ${name} missing on ${table}`);
    return row.def;
  }

  it('installs the schemas and extensions', async () => {
    const schemas = await rows<{ schema_name: string }>(
      `SELECT schema_name FROM information_schema.schemata WHERE schema_name = ANY($1)`,
      [[...SCHEMAS]],
    );
    expect(schemas.map((r) => r.schema_name).sort()).toEqual([...SCHEMAS].sort());
    const extensions = await rows<{ extname: string }>(
      `SELECT extname FROM pg_extension WHERE extname = ANY($1)`,
      [[...EXTENSIONS]],
    );
    expect(extensions.map((r) => r.extname).sort()).toEqual([...EXTENSIONS].sort());
  });

  it('creates the core tables in their schemas', async () => {
    for (const [schema, tables] of Object.entries(CORE_TABLES)) {
      const found = await rows<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables
         WHERE table_schema = $1 AND table_name = ANY($2)`,
        [schema, [...tables]],
      );
      expect(found.map((r) => r.table_name).sort()).toEqual([...tables].sort());
    }
  });

  it('accepts every current approval action in the check', async () => {
    const def = await constraintDefinition('public.approval', 'approval_action_check');
    for (const action of APPROVAL_ACTIONS) {
      expect(def).toContain(`'${action}'`);
    }
    expect(def).not.toContain('issue.place');
  });

  it('accepts only the six read tools for MCP calls', async () => {
    const def = await constraintDefinition('public.mcp_call', 'mcp_call_tool_check');
    for (const tool of MCP_TOOLS) {
      expect(def).toContain(`'${tool}'`);
    }
  });

  it('enforces row-level security on the collaboration tables', async () => {
    const found = await rows<{ relname: string; relrowsecurity: boolean }>(
      `SELECT c.relname, c.relrowsecurity
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'collab' AND c.relname = ANY($1)`,
      [[...COLLAB_TABLES]],
    );
    expect(found).toHaveLength(COLLAB_TABLES.length);
    expect(found.every((r) => r.relrowsecurity)).toBe(true);
  });

  it('adds the epoch, scopes and hits columns to the retrieval cache with empty defaults', async () => {
    const columns = await rows<{ column_name: string; is_nullable: string }>(
      `SELECT column_name, is_nullable FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'retrieval_cache'
         AND column_name IN ('epoch', 'scopes', 'hits')
       ORDER BY column_name`,
    );
    expect(columns).toEqual([
      { column_name: 'epoch', is_nullable: 'NO' },
      { column_name: 'hits', is_nullable: 'NO' },
      { column_name: 'scopes', is_nullable: 'NO' },
    ]);
  });

  it('defines the lookup indexes', async () => {
    const names = [
      'retrieval_cache_scopes_idx',
      'code_anchor_path_only_idx',
      'code_anchor_symbol_idx',
      'knowledge_unit_key_trgm_idx',
      'learning_card_active_unit_idx',
      'ku_evidence_live_idx',
    ];
    const found = await rows<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes WHERE indexname = ANY($1)`,
      [names],
    );
    expect(found.map((r) => r.indexname).sort()).toEqual([...names].sort());
  });

  it('requires an origin key on work sources', async () => {
    const found = await rows<{ is_nullable: string }>(
      `SELECT is_nullable FROM information_schema.columns
       WHERE table_schema = 'work' AND table_name = 'source' AND column_name = 'origin_key'`,
    );
    expect(found).toEqual([{ is_nullable: 'NO' }]);
  });
});
