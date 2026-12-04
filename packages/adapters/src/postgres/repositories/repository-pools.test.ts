// SPDX-License-Identifier: Apache-2.0
import type { Tx } from '@ambrosio/app-kit';
import type { NewJob, SignalEventRow } from '@ambrosio/app-platform';
import type { SignalEnvelope } from '@ambrosio/schemas';
import { describe, expect, it } from 'vitest';

import { createDatabase } from '../db.js';
import type { DbRuntimeRole } from '../role-pools.js';
import { PgUnitOfWork, txOf } from '../unit-of-work.js';
import { PgJobRepository } from './platform-jobs.js';
import { PgLocalModelProfileRepository } from './platform-models.js';
import { PgWorkspaceRepository } from './platform-settings.js';
import { ownerTestDatabaseUrl, setLocalRole } from './repository-db-test.js';
import { PgSignalEventsRepository } from './signal-events-repo.js';

const ownerUrl = ownerTestDatabaseUrl();
const appUrl = process.env['AMBROSIO_TEST_DATABASE_URL'];

type Session = DbRuntimeRole | 'owner';

function uuid(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

class Rollback extends Error {
  readonly outcome: unknown;

  constructor(outcome: unknown) {
    super('rollback');
    this.outcome = outcome;
  }
}

describe.skipIf(!ownerUrl || !appUrl)('repositories under the role pool they are wired to', () => {
  /**
   * Runs `fn` as one session. The app session is the test login itself and the owner session is
   * the migration owner; every other role is reached with SET LOCAL ROLE from the owner login.
   */
  async function asRole<T>(role: Session, fn: (tx: Tx) => Promise<T>): Promise<T> {
    const handle = createDatabase({
      connectionString: (role === 'app' ? appUrl : ownerUrl) as string,
    });
    try {
      await new PgUnitOfWork(handle.db).run(async (tx) => {
        if (role !== 'app' && role !== 'owner') {
          await setLocalRole(tx, role);
        }
        throw new Rollback(await fn(tx));
      });
    } catch (error) {
      if (error instanceof Rollback) {
        return error.outcome as T;
      }
      throw error;
    } finally {
      await handle.close();
    }
    throw new Error('transaction did not roll back');
  }

  const profile = {
    id: uuid(1),
    profileKey: 'pool-test',
    modelId: 'm',
    family: 'f',
    runtime: 'ollama',
    locator: 'tag',
    endpointUri: 'http://127.0.0.1:11434',
    weightsSha256: null,
    license: 'apache-2.0',
    licenseApproved: true,
    hardwareTier: 'gb_8_12',
    assignedTier: 'L1' as const,
    allowedJobs: ['embed'],
  };

  it('lets the review role write a local model profile and the read role list it', async () => {
    const outcome = await asRole('review', async (tx) => {
      const repository = new PgLocalModelProfileRepository(txOf(tx));
      const written = await repository.upsert(tx, profile, 'human_owner');
      await setLocalRole(tx, 'read');
      return { written, listed: await repository.listRecords() };
    });
    expect(outcome.written.ok).toBe(true);
    expect(outcome.listed.ok && outcome.listed.value.map((row) => row.profileKey)).toContain(
      'pool-test',
    );
  });

  it('refuses a local model profile write from the app and ingest roles', async () => {
    for (const role of ['app', 'ingest'] as const) {
      const result = await asRole(role, (tx) =>
        new PgLocalModelProfileRepository(txOf(tx)).upsert(tx, profile, 'human_owner'),
      );
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe('forbidden');
      }
    }
  });

  it('refuses workspace writes from every runtime role and allows the owner', async () => {
    const owner = await asRole('owner', (tx) =>
      new PgWorkspaceRepository(txOf(tx)).upsert({
        slug: 'pool-test-workspace',
        name: 'Pool test',
      }),
    );
    expect(owner.ok).toBe(true);
    for (const role of ['app', 'review'] as const) {
      const result = await asRole(role, (tx) =>
        new PgWorkspaceRepository(txOf(tx)).upsert({
          slug: `pool-test-workspace-${role}`,
          name: 'Pool test',
        }),
      );
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe('forbidden');
      }
    }
  });

  it('lets the app role list workspaces', async () => {
    const result = await asRole('app', (tx) => new PgWorkspaceRepository(txOf(tx)).list());
    expect(result.ok).toBe(true);
  });

  const signal: SignalEventRow = (() => {
    const envelope: SignalEnvelope = {
      connectorId: 'pool-test',
      connectorKind: 'incident-io',
      externalEventId: 'pool-event-1',
      externalEntityId: 'incident-1',
      topicOrChannel: 'incidents',
      eventType: 'incident.created',
      senderIsBot: false,
      lane: 'live',
      occurredAt: '2030-01-01T00:00:00.000Z',
      receivedAt: '2030-01-01T00:00:01.000Z',
      payload: {},
      classification: 'internal',
    };
    return {
      id: uuid(2),
      envelope,
      partitionKey: 'pool-test:incident-1',
      sourcePartition: '0',
      offset: 1n,
      lane: 'live',
      receivedAt: envelope.receivedAt,
    };
  })();

  it('lets the ingest role store a signal event and refuses the app role', async () => {
    const ingest = await asRole('ingest', (tx) =>
      new PgSignalEventsRepository().insertIfNew(tx, signal),
    );
    expect(ingest.ok && ingest.value).toBe('inserted');
    const app = await asRole('app', (tx) => new PgSignalEventsRepository().insertIfNew(tx, signal));
    expect(app.ok).toBe(false);
  });

  const job: NewJob = {
    id: uuid(3),
    kind: 'repository.pool',
    payload: {},
    dedupeKey: null,
    runAt: new Date('2030-01-01T00:00:00.000Z'),
    maxAttempts: 1,
  };

  it('lets the app role enqueue a job and refuses the read role', async () => {
    const app = await asRole('app', (tx) => new PgJobRepository().insert(tx, job));
    expect(app.ok).toBe(true);
    const read = await asRole('read', (tx) => new PgJobRepository().insert(tx, job));
    expect(read.ok).toBe(false);
    if (!read.ok) {
      expect(read.error.code).toBe('forbidden');
    }
  });
});
