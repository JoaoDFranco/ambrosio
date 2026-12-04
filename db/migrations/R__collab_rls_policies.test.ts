// SPDX-License-Identifier: Apache-2.0
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, beforeAll, afterAll } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const policiesSql = readFileSync(join(here, 'R__collab_rls_policies.sql'), 'utf8');
const grantsSql = readFileSync(join(here, 'R__roles_and_grants.sql'), 'utf8');

const FUNCTIONS = [
  'current_user_id()',
  'member_role(uuid)',
  'project_has_members(uuid)',
  'glob_matches(text, text)',
  'acl_allows(uuid, text, text, text)',
] as const;

const ALL_PERMISSIONS = ['read', 'write', 'invoke_agent', 'admin'];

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

/** The application role connects with the credentials of the configured test URL or the env file. */
function appDatabaseUrl(): string | undefined {
  const configured = process.env.AMBROSIO_TEST_DATABASE_URL;
  if (!configured) return undefined;
  const url = new URL(configured);
  const password =
    process.env.AMBROSIO_APP_PASSWORD ??
    readDotEnvValue('AMBROSIO_APP_PASSWORD') ??
    (url.username === 'ambrosio_app' ? decodeURIComponent(url.password) : undefined);
  if (!password) return undefined;
  url.username = 'ambrosio_app';
  url.password = password;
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
const appUrl = appDatabaseUrl();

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

describe('R__collab_rls_policies.sql static', () => {
  it('starts with the licence header and sorts before the metrics and grants repeatables', () => {
    expect(policiesSql.startsWith('-- SPDX-License-Identifier: Apache-2.0\n')).toBe(true);
    const order = [
      'R__brain_visibility',
      'R__collab_rls_policies',
      'R__metrics_views',
      'R__roles_and_grants',
    ];
    expect([...order].sort()).toEqual(order);
  });

  it('defines the user, role, membership, glob and access functions', () => {
    for (const name of [
      'collab.current_user_id()',
      'collab.member_role(p uuid)',
      'collab.project_has_members(p uuid)',
      'collab.glob_matches(pattern text, candidate text)',
      'collab.acl_allows(',
    ]) {
      expect(policiesSql).toContain(`CREATE OR REPLACE FUNCTION ${name}`);
    }
    expect(policiesSql).toContain("current_setting('ambrosio.collab_user', true)");
  });

  it('the two definer functions pin their search path and every function revokes PUBLIC', () => {
    const definers = [
      ...policiesSql.matchAll(/SECURITY DEFINER\s+SET search_path = pg_catalog, collab/g),
    ];
    expect(definers.length).toBe(2);
    for (const name of FUNCTIONS) {
      expect(policiesSql).toContain(`REVOKE EXECUTE ON FUNCTION collab.${name} FROM PUBLIC;`);
    }
  });

  it('drops each policy before creating it so a re-run converges', () => {
    const created = [...policiesSql.matchAll(/CREATE POLICY (\w+) ON (collab\.\w+)/g)].map(
      (m) => `${m[1]} ON ${m[2]}`,
    );
    expect(created.length).toBeGreaterThan(10);
    for (const policy of created) {
      expect(policiesSql).toContain(`DROP POLICY IF EXISTS ${policy};`);
    }
  });

  it('gives the audit ledger no update or delete policy and never weakens row-level security', () => {
    expect(policiesSql).not.toMatch(
      /CREATE POLICY \w+ ON collab\.audit_ledger\s+FOR (UPDATE|DELETE|ALL)/,
    );
    expect(policiesSql).not.toMatch(/DISABLE ROW LEVEL SECURITY|NO FORCE|BYPASSRLS|ALTER TABLE/i);
  });

  it('the grants file refuses a bypass-capable application role and opens the schema to it alone', () => {
    expect(grantsSql).toMatch(/rolname = 'ambrosio_app' AND rolbypassrls/);
    expect(grantsSql).toContain('GRANT USAGE ON SCHEMA collab TO ambrosio_app;');
    expect(grantsSql).not.toMatch(
      /GRANT USAGE ON SCHEMA[^;]*collab[^;]*ambrosio_(ingest|dream|review|meta|read|eval|privacy|sql_ro)/,
    );
    for (const name of FUNCTIONS) {
      expect(grantsSql).toContain(`collab.${name}`);
    }
  });
});

dbDescribe('R__collab_rls_policies.sql database', () => {
  let client: MigrationPgClient;
  let counter = 0;
  let seedProject = '';

  async function setUser(user: string | null): Promise<void> {
    await client.query(`SELECT set_config('ambrosio.collab_user', $1, true)`, [user ?? '']);
  }

  beforeAll(async () => {
    if (!dbUrl || !PgClient) return;
    client = new PgClient({ connectionString: dbUrl });
    await client.connect();
    counter += 1;
    await client.query('BEGIN');
    try {
      const project = await one<{ id: string }>(
        `INSERT INTO brain.project (slug, title, para_kind, template, collab_enabled)
         VALUES ($1, 'Seed', 'project', 'feature', true) RETURNING id`,
        [`rls-seed-${Date.now().toString(36)}-${counter}`],
      );
      seedProject = project.id;
      await setUser('seed-owner');
      await client.query(
        `INSERT INTO collab.project_member (project_id, user_id, role) VALUES ($1, 'seed-owner', 'owner')`,
        [seedProject],
      );
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  });

  afterAll(async () => {
    if (client && seedProject) {
      await client.query(`DELETE FROM brain.project WHERE id = $1`, [seedProject]);
    }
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
    await client.query('SAVEPOINT migration_test');
    await expect(run()).rejects.toMatchObject({ code });
    await client.query('ROLLBACK TO SAVEPOINT migration_test');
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

  async function count(table: string, where = 'true', values: unknown[] = []): Promise<number> {
    return Number(
      (
        await one<{ n: string }>(
          `SELECT count(*)::text AS n FROM collab.${table} WHERE ${where}`,
          values,
        )
      ).n,
    );
  }

  async function allows(
    project: string,
    kind: string,
    resource: string,
    permission: string,
  ): Promise<boolean> {
    return (
      await one<{ ok: boolean }>(`SELECT collab.acl_allows($1, $2, $3, $4) AS ok`, [
        project,
        kind,
        resource,
        permission,
      ])
    ).ok;
  }

  /** Creates a project with its owner through the first-member path; the user stays the current user. */
  async function newProject(owner = 'u-owner'): Promise<string> {
    counter += 1;
    const project = await one<{ id: string }>(
      `INSERT INTO brain.project (slug, title, para_kind, template, collab_enabled)
       VALUES ($1, 'Collab', 'project', 'feature', true) RETURNING id`,
      [`rls-project-${counter}`],
    );
    await setUser(owner);
    await client.query(
      `INSERT INTO collab.project_member (project_id, user_id, role) VALUES ($1, $2, 'owner')`,
      [project.id, owner],
    );
    return project.id;
  }

  async function addMember(project: string, user: string, role: string): Promise<void> {
    await client.query(
      `INSERT INTO collab.project_member (project_id, user_id, role) VALUES ($1, $2, $3)`,
      [project, user, role],
    );
  }

  async function addRule(
    project: string,
    principal: string,
    effect: string,
    resource: string,
    permissions: string[] = ['read'],
    kind = 'path_glob',
  ): Promise<void> {
    await client.query(
      `INSERT INTO collab.acl_rule (project_id, principal, effect, resource_kind, resource, permissions)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [project, principal, effect, kind, resource, permissions],
    );
  }

  async function addLease(project: string, user: string): Promise<void> {
    await client.query(
      `INSERT INTO collab.intent_lease (project_id, user_id, repo_slug, expires_at)
       VALUES ($1, $2, 'service-a', now() + interval '30 minutes')`,
      [project, user],
    );
  }

  let hashCounter = 0;
  async function addLedgerEntry(project: string, sponsor = 'u-owner'): Promise<void> {
    hashCounter += 1;
    const hash = `a${hashCounter.toString(16).padStart(63, '0')}`;
    await client.query(
      `INSERT INTO collab.audit_ledger (project_id, kind, human_sponsor_id, entry_json, prev_entry_hash, entry_hash)
       VALUES ($1, 'shared_edit', $2, '{}', $3, $4)`,
      [project, sponsor, '0'.repeat(64), hash],
    );
  }

  it('the current user is the transaction setting and empty counts as absent', async () => {
    await withRollback(async () => {
      expect(
        (await one<{ u: string | null }>(`SELECT collab.current_user_id() AS u`)).u,
      ).toBeNull();
      await setUser('u1');
      expect((await one<{ u: string | null }>(`SELECT collab.current_user_id() AS u`)).u).toBe(
        'u1',
      );
      await setUser('');
      expect(
        (await one<{ u: string | null }>(`SELECT collab.current_user_id() AS u`)).u,
      ).toBeNull();
    });
    expect((await one<{ u: string | null }>(`SELECT collab.current_user_id() AS u`)).u).toBeNull();
  });

  it('a deny rule on a path pattern beats an allow rule for the same user', async () => {
    await withRollback(async () => {
      const project = await newProject('u1');
      await addRule(project, 'user:u1', 'allow', 'docs/**', ALL_PERMISSIONS);
      expect(await allows(project, 'path_glob', 'docs/security/a.md', 'read')).toBe(true);
      await addRule(project, 'user:u1', 'deny', 'docs/security/*', ['read']);
      expect(await allows(project, 'path_glob', 'docs/security/a.md', 'read')).toBe(false);
      expect(await allows(project, 'path_glob', 'docs/security/a.md', 'write')).toBe(true);
      expect(await allows(project, 'path_glob', 'docs/guide/a.md', 'read')).toBe(true);
    });
  });

  it('a deny rule on a role beats an allow rule for the member who holds that role', async () => {
    await withRollback(async () => {
      const project = await newProject('u-owner');
      await addMember(project, 'u-review', 'reviewer');
      await addRule(project, 'role:reviewer', 'allow', 'docs/**', ['read']);
      await addRule(project, 'role:reviewer', 'deny', 'docs/security/**', ['read']);
      await setUser('u-review');
      expect(await allows(project, 'path_glob', 'docs/guide/a.md', 'read')).toBe(true);
      expect(await allows(project, 'path_glob', 'docs/security/deep/a.md', 'read')).toBe(false);
    });
  });

  it('access is denied by default and without a current user', async () => {
    await withRollback(async () => {
      const project = await newProject('u1');
      await addRule(project, 'user:u1', 'allow', 'docs/**', ['read']);
      expect(await allows(project, 'path_glob', 'src/a.ts', 'read')).toBe(false);
      expect(await allows(project, 'path_glob', 'docs/a.md', 'write')).toBe(false);
      expect(await allows(project, 'artifact_kind', 'docs/a.md', 'read')).toBe(false);
      await setUser(null);
      expect(await allows(project, 'path_glob', 'docs/a.md', 'read')).toBe(false);
    });
  });

  it('a user who is not a member of the project is never allowed', async () => {
    await withRollback(async () => {
      const project = await newProject('u1');
      await addRule(project, 'user:stranger', 'allow', 'docs/**', ['read']);
      await setUser('stranger');
      expect(await allows(project, 'path_glob', 'docs/a.md', 'read')).toBe(false);
    });
  });

  it('star wildcards map to SQL LIKE percent so deny rules cover nested paths', async () => {
    await withRollback(async () => {
      const matches = async (pattern: string, value: string): Promise<boolean> =>
        (await one<{ ok: boolean }>(`SELECT collab.glob_matches($1, $2) AS ok`, [pattern, value]))
          .ok;
      expect(await matches('docs/*', 'docs/a.md')).toBe(true);
      expect(await matches('docs/*', 'docs/a/b.md')).toBe(true);
      expect(await matches('docs/**', 'docs/a/b/c.md')).toBe(true);
      expect(await matches('docs/security/*', 'docs/security/deep/a.md')).toBe(true);
      expect(await matches('docs/a.md', 'docs/aXmd')).toBe(false);
      expect(await matches('docs/a.md', 'docs/a.md/extra')).toBe(false);
    });
  });

  it('with no current user every collaboration table returns no row', async () => {
    await withRollback(async () => {
      const project = await newProject('u1');
      await addMember(project, 'u2', 'reader');
      await addRule(project, 'role:reader', 'allow', 'docs/**');
      await addLease(project, 'u1');
      await addLedgerEntry(project, 'u1');
      expect(await count('acl_rule')).toBe(1);
      expect(await count('intent_lease')).toBe(1);
      expect(await count('audit_ledger')).toBe(1);

      await setUser(null);
      expect(await count('acl_rule')).toBe(0);
      expect(await count('intent_lease')).toBe(0);
      expect(await count('audit_ledger')).toBe(0);
      expect(
        (await one<{ r: string | null }>(`SELECT collab.member_role($1) AS r`, [project])).r,
      ).toBeNull();
    });
  });

  it('a user who is not a member sees no row of the project', async () => {
    await withRollback(async () => {
      const project = await newProject('u1');
      await addRule(project, 'role:reader', 'allow', 'docs/**');
      await addLease(project, 'u1');
      await addLedgerEntry(project, 'u1');
      await setUser('stranger');
      expect(await count('acl_rule')).toBe(0);
      expect(await count('intent_lease')).toBe(0);
      expect(await count('audit_ledger')).toBe(0);
      await setUser('u1');
      expect(await count('acl_rule')).toBe(1);
      expect(await count('intent_lease')).toBe(1);
      expect(await count('audit_ledger')).toBe(1);
    });
  });

  it('a member sees only the rows of the projects they belong to', async () => {
    await withRollback(async () => {
      const first = await newProject('u1');
      await addRule(first, 'role:reader', 'allow', 'docs/**');
      const second = await newProject('u9');
      await addRule(second, 'role:reader', 'allow', 'src/**');
      await addRule(second, 'role:reader', 'allow', 'lib/**');
      await setUser('u1');
      expect(await count('acl_rule')).toBe(1);
      expect(await count('acl_rule', 'project_id = $1', [second])).toBe(0);
      expect(
        (await one<{ r: string | null }>(`SELECT collab.member_role($1) AS r`, [first])).r,
      ).toBe('owner');
      expect(
        (await one<{ r: string | null }>(`SELECT collab.member_role($1) AS r`, [second])).r,
      ).toBeNull();
    });
  });

  it('a project member sees the other members of the project and an outsider does not', async () => {
    await withRollback(async () => {
      const project = await newProject('u1');
      await addMember(project, 'u2', 'reader');
      await addMember(project, 'u3', 'maintainer');
      await setUser('u2');
      expect(await count('project_member', 'project_id = $1', [project])).toBe(3);
      expect((await one<{ r: string }>(`SELECT collab.member_role($1) AS r`, [project])).r).toBe(
        'reader',
      );
      await setUser('stranger');
      expect(
        (await one<{ r: string | null }>(`SELECT collab.member_role($1) AS r`, [project])).r,
      ).toBeNull();
    });
  });

  it('only an owner changes members and access rules', async () => {
    await withRollback(async () => {
      const project = await newProject('u-owner');
      await addMember(project, 'u-maint', 'maintainer');
      await addMember(project, 'u-contrib', 'contributor');
      await addMember(project, 'u-review', 'reviewer');
      await addMember(project, 'u-read', 'reader');
      await addRule(project, 'role:reader', 'allow', 'docs/**');

      const roles: Record<string, string> = {
        'u-maint': 'maintainer',
        'u-contrib': 'contributor',
        'u-review': 'reviewer',
        'u-read': 'reader',
      };
      for (const [user, role] of Object.entries(roles)) {
        await setUser(user);
        await expectQueryError(() => addMember(project, `new-${user}`, 'reader'), '42501');
        await expectQueryError(() => addRule(project, 'role:reader', 'allow', 'src/**'), '42501');
        await client.query(`UPDATE collab.project_member SET role = 'owner' WHERE user_id = $1`, [
          user,
        ]);
        await client.query(`DELETE FROM collab.project_member WHERE user_id = 'u-owner'`);
        expect(await count('project_member', 'project_id = $1', [project])).toBe(5);
        expect(
          (
            await one<{ role: string }>(
              `SELECT role FROM collab.project_member WHERE user_id = $1`,
              [user],
            )
          ).role,
        ).toBe(role);
        await client.query(`DELETE FROM collab.acl_rule WHERE project_id = $1`, [project]);
        expect(await count('acl_rule')).toBe(1);
        await client.query(`UPDATE collab.acl_rule SET effect = 'deny' WHERE project_id = $1`, [
          project,
        ]);
        expect((await one<{ effect: string }>(`SELECT effect FROM collab.acl_rule`)).effect).toBe(
          'allow',
        );
      }

      await setUser('u-owner');
      await addMember(project, 'u-new', 'reader');
      await addRule(project, 'role:reader', 'deny', 'src/**');
      await client.query(
        `UPDATE collab.project_member SET role = 'reviewer' WHERE user_id = 'u-new'`,
      );
      expect(await count('project_member', "user_id = 'u-new' AND role = 'reviewer'")).toBe(1);
      await client.query(`DELETE FROM collab.project_member WHERE user_id = 'u-new'`);
      expect(await count('project_member', "user_id = 'u-new'")).toBe(0);
    });
  });

  it('a project with no member accepts only its owner-to-be as the first member', async () => {
    await withRollback(async () => {
      counter += 1;
      const project = (
        await one<{ id: string }>(
          `INSERT INTO brain.project (slug, title, para_kind, template)
           VALUES ($1, 'Empty', 'project', 'feature') RETURNING id`,
          [`rls-empty-${counter}`],
        )
      ).id;
      await setUser(null);
      await expectQueryError(() => addMember(project, 'u1', 'owner'), '42501');
      await setUser('u1');
      await expectQueryError(() => addMember(project, 'u1', 'reader'), '42501');
      await expectQueryError(() => addMember(project, 'u2', 'owner'), '42501');
      await addMember(project, 'u1', 'owner');
      await setUser('u2');
      await expectQueryError(() => addMember(project, 'u2', 'owner'), '42501');
      await setUser('u1');
      await addMember(project, 'u2', 'reader');
    });
  });


  it('a member appends to the audit ledger and nobody changes or removes an entry', async () => {
    await withRollback(async () => {
      const project = await newProject('u-owner');
      await addMember(project, 'u-read', 'reader');
      await addLedgerEntry(project, 'u-owner');
      await setUser('u-read');
      await addLedgerEntry(project, 'u-read');
      await setUser('stranger');
      await expectQueryError(() => addLedgerEntry(project, 'stranger'), '42501');

      for (const user of ['u-owner', 'u-read']) {
        await setUser(user);
        const updated = await client.query(
          `UPDATE collab.audit_ledger SET entry_json = '{"edited":true}' RETURNING seq`,
        );
        expect(updated.rows).toEqual([]);
        const deleted = await client.query(`DELETE FROM collab.audit_ledger RETURNING seq`);
        expect(deleted.rows).toEqual([]);
        expect(await count('audit_ledger')).toBe(2);
      }
    });
  });

  it('the policies of each table cover exactly the commands the rules allow', async () => {
    const { rows } = await client.query<{ tablename: string; cmd: string; roles: string }>(
      `SELECT tablename, cmd, roles::text AS roles FROM pg_policies WHERE schemaname = 'collab'
       ORDER BY tablename, cmd, policyname`,
    );
    const byTable = (table: string): string[] =>
      rows.filter((r) => r.tablename === table).map((r) => r.cmd);
    expect(byTable('project_member')).toEqual(['DELETE', 'INSERT', 'SELECT', 'SELECT', 'UPDATE']);
    expect(byTable('acl_rule')).toEqual(['DELETE', 'INSERT', 'SELECT', 'UPDATE']);
    expect(byTable('intent_lease')).toEqual(['DELETE', 'INSERT', 'SELECT', 'UPDATE']);
    expect(byTable('audit_ledger')).toEqual(['INSERT', 'SELECT']);
    const lookup = rows.filter((r) => r.roles === '{ambrosio_owner}');
    expect(lookup.map((r) => `${r.tablename} ${r.cmd}`)).toEqual(['project_member SELECT']);
  });

  it('applying the policy file again leaves the same policies and the same answers', async () => {
    await withRollback(async () => {
      const before = (
        await client.query<{ policyname: string }>(
          `SELECT policyname FROM pg_policies WHERE schemaname = 'collab' ORDER BY tablename, policyname`,
        )
      ).rows.map((r) => r.policyname);
      await client.query(policiesSql);
      await client.query(policiesSql);
      const after = (
        await client.query<{ policyname: string }>(
          `SELECT policyname FROM pg_policies WHERE schemaname = 'collab' ORDER BY tablename, policyname`,
        )
      ).rows.map((r) => r.policyname);
      expect(after).toEqual(before);
      const project = await newProject('u1');
      await addRule(project, 'user:u1', 'allow', 'docs/**', ['read']);
      expect(await allows(project, 'path_glob', 'docs/a.md', 'read')).toBe(true);
    });
  });

  it('only the application role may execute the collaboration functions', async () => {
    for (const name of FUNCTIONS) {
      expect(
        (
          await one<{ ok: boolean }>(
            `SELECT has_function_privilege('ambrosio_app', $1, 'EXECUTE') AS ok`,
            [`collab.${name}`],
          )
        ).ok,
        name,
      ).toBe(true);
      for (const role of [
        'ambrosio_ingest',
        'ambrosio_dream',
        'ambrosio_review',
        'ambrosio_meta',
        'ambrosio_read',
        'ambrosio_eval',
        'ambrosio_privacy',
        'ambrosio_sql_ro',
      ]) {
        expect(
          (
            await one<{ ok: boolean }>(`SELECT has_function_privilege($1, $2, 'EXECUTE') AS ok`, [
              role,
              `collab.${name}`,
            ])
          ).ok,
          `${role} ${name}`,
        ).toBe(false);
      }
    }
  });

  describe.skipIf(!appUrl)('as the application role', () => {
    let app: MigrationPgClient;

    beforeAll(async () => {
      if (!appUrl || !PgClient) return;
      app = new PgClient({ connectionString: appUrl });
      await app.connect();
    });

    afterAll(async () => {
      await app?.end();
    });

    async function inTransaction(user: string | null, fn: () => Promise<void>): Promise<void> {
      await app.query('BEGIN');
      try {
        await app.query(`SELECT set_config('ambrosio.collab_user', $1, true)`, [user ?? '']);
        await fn();
      } finally {
        await app.query('ROLLBACK');
      }
    }

    async function appCount(table: string): Promise<number> {
      const { rows } = await app.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM collab.${table} WHERE project_id = $1`,
        [seedProject],
      );
      return Number(rows[0]?.n);
    }

    it('returns no member row without a current user and for a user outside the project', async () => {
      await inTransaction(null, async () => {
        expect(await appCount('project_member')).toBe(0);
      });
      await inTransaction('stranger', async () => {
        expect(await appCount('project_member')).toBe(0);
      });
      await inTransaction('seed-owner', async () => {
        expect(await appCount('project_member')).toBe(1);
      });
    });

    it('applies the deny-first rule through the access function', async () => {
      await inTransaction('seed-owner', async () => {
        const rule = (effect: string, resource: string): Promise<unknown> =>
          app.query(
            `INSERT INTO collab.acl_rule (project_id, principal, effect, resource_kind, resource, permissions)
             VALUES ($1, 'user:seed-owner', $2, 'path_glob', $3, ARRAY['read'])`,
            [seedProject, effect, resource],
          );
        await rule('allow', 'docs/**');
        await rule('deny', 'docs/security/*');
        const ask = async (resource: string): Promise<boolean> =>
          (
            await app.query<{ ok: boolean }>(
              `SELECT collab.acl_allows($1, 'path_glob', $2, 'read') AS ok`,
              [seedProject, resource],
            )
          ).rows[0]?.ok ?? false;
        expect(await ask('docs/security/a.md')).toBe(false);
        expect(await ask('docs/guide/a.md')).toBe(true);
      });
    });

    it('is refused a rule write by a user who is not an owner of the project', async () => {
      await inTransaction('stranger', async () => {
        await expect(
          app.query(
            `INSERT INTO collab.acl_rule (project_id, principal, effect, resource_kind, resource, permissions)
             VALUES ($1, 'role:reader', 'allow', 'path_glob', 'docs/**', ARRAY['read'])`,
            [seedProject],
          ),
        ).rejects.toMatchObject({ code: '42501' });
      });
    });

    it('fails with a permission error when it updates or deletes an audit ledger entry', async () => {
      await expect(
        app.query(`UPDATE collab.audit_ledger SET entry_json = '{}'`),
      ).rejects.toMatchObject({
        code: '42501',
      });
      await expect(app.query(`DELETE FROM collab.audit_ledger`)).rejects.toMatchObject({
        code: '42501',
      });
      await expect(app.query(`TRUNCATE collab.audit_ledger`)).rejects.toMatchObject({
        code: '42501',
      });
    });

    it('appends to the audit ledger as a member through its sequence', async () => {
      await inTransaction('seed-owner', async () => {
        const inserted = await app.query<{ seq: string }>(
          `INSERT INTO collab.audit_ledger (project_id, kind, human_sponsor_id, entry_json, prev_entry_hash, entry_hash)
           VALUES ($1, 'member_change', 'seed-owner', '{}', $2, $3) RETURNING seq::text`,
          [seedProject, '0'.repeat(64), 'c'.repeat(64)],
        );
        expect(inserted.rows).toHaveLength(1);
        expect(await appCount('audit_ledger')).toBe(1);
      });
      await inTransaction(null, async () => {
        expect(await appCount('audit_ledger')).toBe(0);
      });
    });

    it('refuses intent lease writes from contributors and other non-maintainer roles', async () => {
      await inTransaction('seed-owner', async () => {
        await app.query(
          `INSERT INTO collab.project_member (project_id, user_id, role)
           VALUES ($1, 'u-contrib', 'contributor'), ($1, 'u-maint', 'maintainer')`,
          [seedProject],
        );
        await app.query(`SELECT set_config('ambrosio.collab_user', 'u-contrib', true)`);
        await app.query('SAVEPOINT lease_deny');
        await expect(
          app.query(
            `INSERT INTO collab.intent_lease (project_id, user_id, repo_slug, expires_at)
             VALUES ($1, 'u-contrib', 'repo-a', now() + interval '1 hour')`,
            [seedProject],
          ),
        ).rejects.toMatchObject({ code: '42501' });
        await app.query('ROLLBACK TO SAVEPOINT lease_deny');
        await app.query(`SELECT set_config('ambrosio.collab_user', 'u-maint', true)`);
        await app.query(
          `INSERT INTO collab.intent_lease (project_id, user_id, repo_slug, expires_at)
           VALUES ($1, 'u-maint', 'repo-a', now() + interval '1 hour')`,
          [seedProject],
        );
      });
    });

    it('cannot disable the policies it is bound by', async () => {
      await expect(
        app.query(`ALTER TABLE collab.acl_rule DISABLE ROW LEVEL SECURITY`),
      ).rejects.toMatchObject({
        code: '42501',
      });
      await expect(
        app.query(`SET row_security = off; SELECT count(*) FROM collab.acl_rule`),
      ).rejects.toMatchObject({
        code: '42501',
      });
      await app.query(`RESET row_security`);
    });
  });
});
