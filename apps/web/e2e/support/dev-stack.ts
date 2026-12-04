// SPDX-License-Identifier: Apache-2.0
// Starts the dev server for the browser tests: a fresh temporary home, freshly provisioned and
// migrated databases for the two demo workspaces, the built console and the server with the dev
// adapters. It stays in the foreground until Playwright stops it.
//
// Run with Node's type stripping; it only needs the database settings of `.env` (host, port and
// the bootstrap password) and a `psql` client. Migrations come from a `flyway` command when one
// is on the path, otherwise from the Flyway container image.

import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { E2E_HOME, E2E_HOST, E2E_PORT, FEATURE_WORKSPACE, STUDY_WORKSPACE } from './paths.ts';

const WEB_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const REPO_ROOT = path.resolve(WEB_DIR, '../..');
const SERVER_DIR = path.join(REPO_ROOT, 'apps/server');

const LOGIN_ROLES = [
  'ingest',
  'dream',
  'review',
  'meta',
  'read',
  'eval',
  'privacy',
  'app',
  'sql_ro',
] as const;

const EXTENSIONS = ['pgcrypto', 'pg_trgm', 'vector'] as const;

function fail(message: string): never {
  process.stderr.write(`dev-stack: ${message}\n`);
  process.exit(1);
}

function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') {
    return fail(`${name} is not set; copy .env.example to .env and load it`);
  }
  return value;
}

function quoteIdentifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

function quoteLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

const dbHost = process.env['AMBROSIO_DB_HOST'] ?? '127.0.0.1';
const dbPort = process.env['AMBROSIO_DB_PORT'] ?? '5432';
const bootstrapPassword = required('AMBROSIO_BOOTSTRAP_PASSWORD');
const ownerPassword = required('AMBROSIO_OWNER_PASSWORD');

function psql(
  database: string,
  sql: string,
  role = 'ambrosio_bootstrap',
  password = bootstrapPassword,
): string {
  const result = spawnSync(
    'psql',
    [
      '-X',
      '-q',
      '-A',
      '-t',
      '-v',
      'ON_ERROR_STOP=1',
      '-h',
      dbHost,
      '-p',
      dbPort,
      '-U',
      role,
      '-d',
      database,
    ],
    { input: sql, encoding: 'utf8', env: { ...process.env, PGPASSWORD: password } },
  );
  if (result.status !== 0) {
    return fail(`psql failed on ${database}: ${result.stderr.trim().split('\n')[0] ?? ''}`);
  }
  return result.stdout;
}

function databaseName(slug: string): string {
  return `ambrosio_ws_${slug.replaceAll('-', '_')}`;
}

function flywayCommand(database: string): {
  command: string;
  args: string[];
  env: Record<string, string>;
} {
  const env = {
    FLYWAY_URL: `jdbc:postgresql://${dbHost}:${dbPort}/${database}`,
    FLYWAY_USER: 'ambrosio_owner',
    FLYWAY_PASSWORD: ownerPassword,
    REDGATE_DISABLE_TELEMETRY: 'true',
  };
  const native = spawnSync('flyway', ['-v'], { encoding: 'utf8' });
  if (native.status === 0) {
    return {
      command: 'flyway',
      args: [
        `-configFiles=${path.join(REPO_ROOT, 'db/flyway.toml')}`,
        `-locations=filesystem:${path.join(REPO_ROOT, 'db/migrations')}`,
        'migrate',
      ],
      env,
    };
  }
  return {
    command: 'docker',
    args: [
      'run',
      '--rm',
      '--network',
      'host',
      '-v',
      `${path.join(REPO_ROOT, 'db/flyway.toml')}:/flyway/conf/flyway.toml:ro`,
      '-v',
      `${path.join(REPO_ROOT, 'db/migrations')}:/flyway/sql:ro`,
      '-e',
      'FLYWAY_CONFIG_FILES=/flyway/conf/flyway.toml',
      '-e',
      'FLYWAY_URL',
      '-e',
      'FLYWAY_USER',
      '-e',
      'FLYWAY_PASSWORD',
      '-e',
      'REDGATE_DISABLE_TELEMETRY',
      'flyway/flyway:11-alpine',
      'migrate',
    ],
    env,
  };
}

function migrate(database: string): void {
  const plan = flywayCommand(database);
  const result = spawnSync(plan.command, plan.args, {
    encoding: 'utf8',
    env: { ...process.env, ...plan.env },
  });
  if (result.status !== 0) {
    fail(`flyway migrate failed on ${database}: ${result.stdout.split('\n').slice(-5).join(' ')}`);
  }
}

function createWorkspaceDatabase(slug: string, rolePasswords: ReadonlyMap<string, string>): void {
  const database = databaseName(slug);
  const quoted = quoteIdentifier(database);
  psql('postgres', `DROP DATABASE IF EXISTS ${quoted} WITH (FORCE);\n`);
  psql('postgres', `CREATE DATABASE ${quoted} OWNER ambrosio_owner;\n`);
  psql(
    database,
    EXTENSIONS.map((name) => `CREATE EXTENSION IF NOT EXISTS ${quoteIdentifier(name)};\n`).join(''),
  );
  migrate(database);
  psql(
    database,
    `INSERT INTO brain.workspace (slug, name) VALUES (${quoteLiteral(slug)}, ${quoteLiteral(slug)}) ON CONFLICT (slug) DO NOTHING;\n`,
    'ambrosio_owner',
    ownerPassword,
  );
  const prefix = `ws_${slug.replaceAll('-', '_')}`;
  const statements: string[] = [];
  const logins: string[] = [];
  for (const role of LOGIN_ROLES) {
    const login = quoteIdentifier(`${prefix}_${role}`);
    const password = rolePasswords.get(role) ?? fail(`no password for ${role}`);
    logins.push(login);
    statements.push(
      `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = ${quoteLiteral(`${prefix}_${role}`)}) THEN ` +
        `CREATE ROLE ${login} WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS INHERIT; END IF; END $$;\n`,
      `ALTER ROLE ${login} WITH LOGIN PASSWORD ${quoteLiteral(password)};\n`,
      `GRANT ${quoteIdentifier(`ambrosio_${role}`)} TO ${login} WITH INHERIT TRUE;\n`,
    );
    if (role === 'sql_ro') {
      statements.push(`ALTER ROLE ${login} SET default_transaction_read_only = on;\n`);
    }
  }
  statements.push(
    `REVOKE CONNECT ON DATABASE ${quoted} FROM PUBLIC;\n`,
    `REVOKE CONNECT ON DATABASE ${quoted} FROM ambrosio_app, ambrosio_sql_ro;\n`,
    `GRANT CONNECT ON DATABASE ${quoted} TO ${logins.join(', ')};\n`,
  );
  psql(database, statements.join(''));
}

function main(): void {
  rmSync(E2E_HOME, { recursive: true, force: true });
  mkdirSync(path.join(E2E_HOME, 'supervisor'), { recursive: true, mode: 0o700 });

  const rolePasswords = new Map<string, string>(
    LOGIN_ROLES.map((role) => [role, randomBytes(16).toString('hex')]),
  );
  for (const slug of [FEATURE_WORKSPACE, STUDY_WORKSPACE]) {
    createWorkspaceDatabase(slug, rolePasswords);
  }

  // The server reads the per-workspace database passwords through the platform secret service. A
  // headless machine has none, so a stand-in serves the generated passwords for the database role
  // entries and reports every other entry as missing (exit 1, no output).
  const shimDir = `${E2E_HOME}-bin`;
  rmSync(shimDir, { recursive: true, force: true });
  mkdirSync(shimDir, { recursive: true });
  const cases = [...rolePasswords]
    .map(
      ([role, password]) =>
        `  db.role.${role.replaceAll('_', '')}) printf '%s\\n' ${quoteLiteral(password)} ;;`,
    )
    .join('\n');
  const shim = path.join(shimDir, 'secret-tool');
  writeFileSync(
    shim,
    `#!/bin/sh\n# usage: secret-tool lookup service <service> account <name>\ncase "$5" in\n${cases}\n  *) exit 1 ;;\nesac\n`,
  );
  chmodSync(shim, 0o755);

  const build = spawnSync('pnpm', ['--filter', '@ambrosio/web', 'build'], {
    cwd: REPO_ROOT,
    stdio: 'inherit',
  });
  if (build.status !== 0) {
    fail('building the console failed');
  }

  const server = spawn(path.join(REPO_ROOT, 'node_modules/.bin/tsx'), ['src/main.ts'], {
    cwd: SERVER_DIR,
    stdio: 'inherit',
    env: {
      ...process.env,
      PATH: `${shimDir}${path.delimiter}${process.env['PATH'] ?? ''}`,
      AMBROSIO_DEV: '1',
      AMBROSIO_HOME: E2E_HOME,
      AMBROSIO_PORT: String(E2E_PORT),
    },
  });
  const stop = (): void => {
    server.kill('SIGTERM');
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  server.on('exit', (code) => {
    process.exit(code ?? 0);
  });
  process.stderr.write(`dev-stack: server starting on http://${E2E_HOST}:${String(E2E_PORT)}\n`);
}

main();
