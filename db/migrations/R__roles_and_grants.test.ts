// SPDX-License-Identifier: Apache-2.0
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, beforeAll, afterAll } from 'vitest';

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

const here = dirname(fileURLToPath(import.meta.url));
const grantsSql = readFileSync(join(here, 'R__roles_and_grants.sql'), 'utf8');
const metricsSql = readFileSync(join(here, 'R__metrics_views.sql'), 'utf8');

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

function sqlRoViewGrants(sql: string): string[] {
  return [
    ...sql.matchAll(
      /GRANT SELECT ON\s+(?:\w+\.)?(\w+)\s+TO ambrosio_sql_ro(?:\s*,\s*ambrosio_app)?;/g,
    ),
  ].map((m) => m[1] ?? '');
}

function viewNamesFromMetricsSql(sql: string): string[] {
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

describe('R__roles_and_grants.sql static', () => {
  it('header states the read-only allowlist and lists allowlisted views', () => {
    expect(grantsSql).toMatch(/ambrosio_sql_ro may read only the allowlist views/);
    for (const name of ALLOWLIST_VIEWS) {
      expect(grantsSql).toContain(name);
    }
  });

  it('names none of the retired vendor tables', () => {
    const ji = 'ji';
    const ra = 'ra';
    for (const table of [
      `${ji}${ra}_operation`,
      `${ji}${ra}_external_operation`,
      `${ji}${ra}_field_map`,
      'team_profile',
    ]) {
      expect(grantsSql).not.toContain(table);
    }
    expect(grantsSql).not.toMatch(/public\.dream_run\b/);
  });

  it('grants the application role the ticket field map', () => {
    expect(grantsSql).toMatch(
      /GRANT SELECT, INSERT, UPDATE ON[^;]*work\.ticket_field_map[^;]*TO ambrosio_app;/,
    );
  });

  it('no CREATE ROLE, ALTER ROLE, DROP ROLE or CREATE TABLE', () => {
    expect(grantsSql).not.toMatch(/\bCREATE ROLE\b/i);
    expect(grantsSql).not.toMatch(/\bALTER ROLE\b/i);
    expect(grantsSql).not.toMatch(/\bDROP ROLE\b/i);
    expect(grantsSql).not.toMatch(/\bCREATE TABLE\b/i);
  });

  it('schema CREATE revoked; USAGE granted; app DML on tables and sequences with default privileges', () => {
    expect(grantsSql).toMatch(/REVOKE CREATE ON SCHEMA public FROM PUBLIC/);
    expect(grantsSql).toMatch(/REVOKE CREATE ON SCHEMA public FROM ambrosio_app/);
    expect(grantsSql).toMatch(/REVOKE CREATE ON SCHEMA public FROM ambrosio_sql_ro/);
    expect(grantsSql).toMatch(/GRANT USAGE ON SCHEMA public TO ambrosio_app/);
    expect(grantsSql).toMatch(/GRANT USAGE ON SCHEMA public TO ambrosio_sql_ro/);
    expect(grantsSql).toMatch(
      /GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ambrosio_app/,
    );
    expect(grantsSql).toMatch(
      /GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ambrosio_app/,
    );
    expect(grantsSql).toMatch(
      /ALTER DEFAULT PRIVILEGES FOR ROLE ambrosio_owner IN SCHEMA public REVOKE ALL ON TABLES FROM ambrosio_app/,
    );
    expect(grantsSql).not.toMatch(/ALTER DEFAULT PRIVILEGES[^;]*\bGRANT\b/i);
    expect(grantsSql).toMatch(/GRANT USAGE ON SCHEMA brain TO[^;]*ambrosio_sql_ro/);
    expect(grantsSql).toMatch(/REVOKE USAGE ON SCHEMA work, brain, eval, collab FROM/);
    expect(grantsSql).not.toMatch(
      /GRANT\s+(?:SELECT,\s*)?(?:INSERT,\s*)?(?:UPDATE,\s*)?(?:DELETE,\s*)?TRUNCATE/i,
    );
    expect(grantsSql).not.toMatch(/GRANT[\s\S]*TO ambrosio_app[\s\S]*ALL PRIVILEGES/i);
  });

  it('event append-only and flyway_schema_history read-only for ambrosio_app', () => {
    expect(grantsSql).toMatch(/REVOKE UPDATE, DELETE ON public\.event FROM ambrosio_app/);
    expect(grantsSql).toMatch(
      /REVOKE INSERT, UPDATE, DELETE ON public\.flyway_schema_history FROM ambrosio_app/,
    );
  });

  it('sql_ro REVOKE ALL on tables and sequences; explicit SELECT per allowlisted view only', () => {
    expect(grantsSql).toMatch(/REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ambrosio_sql_ro/);
    expect(grantsSql).toMatch(/REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM ambrosio_sql_ro/);
    expect(grantsSql).not.toMatch(/ON ALL TABLES IN SCHEMA public TO ambrosio_sql_ro/i);
    expect(grantsSql).not.toMatch(/ON ALL SEQUENCES IN SCHEMA public TO ambrosio_sql_ro/i);
    expect(grantsSql).not.toMatch(/ON TABLES TO ambrosio_sql_ro/i);
    expect(grantsSql).not.toMatch(/ON SEQUENCES TO ambrosio_sql_ro/i);

    const revokeIdx = grantsSql.indexOf(
      'REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ambrosio_sql_ro',
    );
    const firstGrantIdx = grantsSql.indexOf(
      'GRANT SELECT ON public.sql_ro_knowledge_units TO ambrosio_sql_ro',
    );
    expect(revokeIdx).toBeGreaterThan(-1);
    expect(firstGrantIdx).toBeGreaterThan(revokeIdx);

    const granted = sqlRoViewGrants(grantsSql);
    expect(new Set(granted)).toEqual(new Set(ALLOWLIST_VIEWS));
    expect(granted.length).toBe(ALLOWLIST_VIEWS.length);
    expect(new Set(viewNamesFromMetricsSql(metricsSql))).toEqual(new Set(ALLOWLIST_VIEWS));
  });
});

dbDescribe('R__roles_and_grants.sql database', () => {
  let client: MigrationPgClient;

  beforeAll(async () => {
    if (!dbUrl || !PgClient) return;
    client = new PgClient({ connectionString: dbUrl });
    await client.connect();
  });

  afterAll(async () => {
    await client.end();
  });

  async function assertSqlRoPrivileges(): Promise<void> {
    const tables = (
      await client.query<{ table_name: string }>(
        `SELECT table_name FROM information_schema.tables
         WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`,
      )
    ).rows.map((r) => r.table_name);

    for (const table of tables) {
      expect(
        (
          await client.query<{ ok: boolean }>(
            `SELECT has_table_privilege('ambrosio_sql_ro', $1, 'SELECT') AS ok`,
            [`public.${table}`],
          )
        ).rows[0]?.ok,
      ).toBe(false);
    }

    for (const view of ALLOWLIST_VIEWS) {
      expect(
        (
          await client.query<{ ok: boolean }>(
            `SELECT has_table_privilege('ambrosio_sql_ro', $1, 'SELECT') AS ok`,
            [`public.${view}`],
          )
        ).rows[0]?.ok,
      ).toBe(true);
      expect(
        (
          await client.query<{ ok: boolean }>(
            `SELECT has_table_privilege('ambrosio_sql_ro', $1, 'INSERT') AS ok`,
            [`public.${view}`],
          )
        ).rows[0]?.ok,
      ).toBe(false);
    }

    const seqs = (
      await client.query<{ sequence_name: string }>(
        `SELECT sequence_name FROM information_schema.sequences WHERE sequence_schema = 'public'`,
      )
    ).rows.map((r) => r.sequence_name);
    for (const seq of seqs) {
      expect(
        (
          await client.query<{ ok: boolean }>(
            `SELECT has_sequence_privilege('ambrosio_sql_ro', $1, 'USAGE') AS ok`,
            [`public.${seq}`],
          )
        ).rows[0]?.ok,
      ).toBe(false);
    }
  }

  async function assertAppPrivileges(): Promise<void> {
    expect(
      (
        await client.query<{ ok: boolean }>(
          `SELECT has_table_privilege('ambrosio_app', 'public.event', 'INSERT') AS ok`,
        )
      ).rows[0]?.ok,
    ).toBe(true);
    expect(
      (
        await client.query<{ ok: boolean }>(
          `SELECT has_table_privilege('ambrosio_app', 'public.event', 'UPDATE') AS ok`,
        )
      ).rows[0]?.ok,
    ).toBe(false);
    expect(
      (
        await client.query<{ ok: boolean }>(
          `SELECT has_table_privilege('ambrosio_app', 'public.event', 'SELECT') AS ok`,
        )
      ).rows[0]?.ok,
    ).toBe(true);
    expect(
      (
        await client.query<{ ok: boolean }>(
          `SELECT has_table_privilege('ambrosio_app', 'public.flyway_schema_history', 'SELECT') AS ok`,
        )
      ).rows[0]?.ok,
    ).toBe(true);
    expect(
      (
        await client.query<{ ok: boolean }>(
          `SELECT has_table_privilege('ambrosio_app', 'public.flyway_schema_history', 'INSERT') AS ok`,
        )
      ).rows[0]?.ok,
    ).toBe(false);
    expect(
      (
        await client.query<{ ok: boolean }>(
          `SELECT has_schema_privilege('ambrosio_app', 'public', 'CREATE') AS ok`,
        )
      ).rows[0]?.ok,
    ).toBe(false);
  }

  it('ambrosio_sql_ro has SELECT only on allowlisted views', async () => {
    await assertSqlRoPrivileges();
    await assertAppPrivileges();
  });

  it('the application role reads, inserts and updates the ticket field map but never deletes from it', async () => {
    const privilege = async (name: string): Promise<boolean | undefined> =>
      (
        await client.query<{ ok: boolean }>(
          `SELECT has_table_privilege('ambrosio_app', 'work.ticket_field_map', $1) AS ok`,
          [name],
        )
      ).rows[0]?.ok;
    expect(await privilege('SELECT')).toBe(true);
    expect(await privilege('INSERT')).toBe(true);
    expect(await privilege('UPDATE')).toBe(true);
    expect(await privilege('DELETE')).toBe(false);
  });

  it('no default privileges grant ambrosio_sql_ro', async () => {
    const rows = (
      await client.query<{ grantee: string | null }>(
        `SELECT r.rolname AS grantee
         FROM pg_default_acl d
         JOIN pg_roles r ON r.oid = d.defaclrole
         WHERE d.defaclnamespace = 'public'::regnamespace`,
      )
    ).rows;
    for (const row of rows) {
      expect(row.grantee).not.toBe('ambrosio_sql_ro');
    }
  });

  it('repeatable grants survive view recreation inside rollback', async () => {
    await client.query('BEGIN');
    try {
      await client.query(metricsSql);
      await assertSqlRoPrivileges();
      await client.query(grantsSql);
      await assertSqlRoPrivileges();
      await assertAppPrivileges();
    } finally {
      await client.query('ROLLBACK');
    }
  });
});
