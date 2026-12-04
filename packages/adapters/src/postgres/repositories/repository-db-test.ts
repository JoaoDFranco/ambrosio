// SPDX-License-Identifier: Apache-2.0
/**
 * Database URLs and role helpers for repository integration tests. Owner credentials are required
 * when the repository under test wires to a pool other than ambrosio_app.
 */

import type { Tx } from '@ambrosio/app-kit';
import { sql } from 'kysely';

import type { DbRuntimeRole } from '../role-pools.js';
import { createDatabase } from '../db.js';
import { PgUnitOfWork, txOf } from '../unit-of-work.js';

export function ownerTestDatabaseUrl(): string | undefined {
  const configured = process.env['AMBROSIO_TEST_DATABASE_URL'];
  const ownerPassword = process.env['AMBROSIO_OWNER_PASSWORD'];
  if (!configured || !ownerPassword) {
    return undefined;
  }
  const url = new URL(configured);
  url.username = 'ambrosio_owner';
  url.password = ownerPassword;
  return url.toString();
}

/** Switches the open transaction to one runtime role until it ends. */
export async function setLocalRole(tx: Tx, role: DbRuntimeRole): Promise<void> {
  await sql`SET LOCAL ROLE ${sql.raw(`"ambrosio_${role}"`)}`.execute(txOf(tx));
}

export type TestSession = DbRuntimeRole | 'owner';

/** Identifies the committed fixture rows that project-scoped and workspace-scoped tests share. */
export const FIXTURE_PROJECT_ID = '00000000-0000-4000-8000-0000000fa001';
export const FIXTURE_WORKSPACE_ID = '00000000-0000-4000-8000-0000000fa002';

class RolledBack extends Error {
  readonly outcome: unknown;

  constructor(outcome: unknown) {
    super('rolled back');
    this.outcome = outcome;
  }
}

/**
 * Runs `fn` in one transaction that is always rolled back. The app session is the test login
 * itself and the owner session is the migration owner; every other role is reached with
 * SET LOCAL ROLE from the owner login.
 */
export async function rolledBackAs<T>(
  session: TestSession,
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  const connectionString =
    session === 'app' ? process.env['AMBROSIO_TEST_DATABASE_URL'] : ownerTestDatabaseUrl();
  if (connectionString === undefined) {
    throw new Error('database test urls are not configured');
  }
  const handle = createDatabase({ connectionString });
  try {
    await new PgUnitOfWork(handle.db).run(async (tx) => {
      if (session !== 'app' && session !== 'owner') {
        await setLocalRole(tx, session);
      }
      throw new RolledBack(await fn(tx));
    });
  } catch (error) {
    if (error instanceof RolledBack) {
      return error.outcome as T;
    }
    throw error;
  } finally {
    await handle.close();
  }
  throw new Error('transaction did not roll back');
}

/**
 * Creates the project and workspace rows that tests reference. They are committed once as the
 * migration owner and left in place, so parallel test files can share them.
 */
export async function ensureFixtureRows(): Promise<void> {
  const connectionString = ownerTestDatabaseUrl();
  if (connectionString === undefined) {
    throw new Error('owner database url is not configured');
  }
  const handle = createDatabase({ connectionString });
  try {
    await handle.db
      .insertInto('brain.project')
      .values({
        id: FIXTURE_PROJECT_ID,
        slug: 'repository-test-project',
        title: 'Repository test project',
        para_kind: 'project',
        template: 'feature',
      })
      .onConflict((conflict) => conflict.doNothing())
      .execute();
    await handle.db
      .insertInto('brain.workspace')
      .values({
        id: FIXTURE_WORKSPACE_ID,
        slug: 'repository-test-workspace',
        name: 'Repository test workspace',
      })
      .onConflict((conflict) => conflict.doNothing())
      .execute();
  } finally {
    await handle.close();
  }
}

/** True when both the app login and the owner login are configured for database tests. */
export function databaseTestsConfigured(): boolean {
  return (
    process.env['AMBROSIO_TEST_DATABASE_URL'] !== undefined && ownerTestDatabaseUrl() !== undefined
  );
}
