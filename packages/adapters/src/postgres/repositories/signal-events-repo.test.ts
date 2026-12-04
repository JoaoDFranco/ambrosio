// SPDX-License-Identifier: Apache-2.0
import type { Tx } from '@ambrosio/app-kit';
import type { SignalEventRow } from '@ambrosio/app-platform';
import type { SignalEnvelope } from '@ambrosio/schemas';
import { describe, expect, it } from 'vitest';

import { createDatabase } from '../db.js';
import { PgUnitOfWork } from '../unit-of-work.js';
import { ownerTestDatabaseUrl, setLocalRole } from './repository-db-test.js';
import { PgSignalEventsRepository } from './signal-events-repo.js';

const databaseUrl = ownerTestDatabaseUrl() ?? process.env['AMBROSIO_TEST_DATABASE_URL'];

function uuid(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

function signal(
  n: number,
  offset: bigint,
  overrides: {
    lane?: 'live' | 'backfill';
    entity?: string;
    eventType?: string;
    externalId?: string;
  } = {},
): SignalEventRow {
  const lane = overrides.lane ?? 'live';
  const envelope: SignalEnvelope = {
    connectorId: 'repo-test',
    connectorKind: 'incident-io',
    externalEventId: overrides.externalId ?? `event-${n}`,
    externalEntityId: overrides.entity ?? 'incident-1',
    topicOrChannel: 'incidents',
    eventType: overrides.eventType ?? 'incident.created',
    senderIsBot: false,
    lane,
    occurredAt: '2030-01-01T00:00:00.000Z',
    receivedAt: '2030-01-01T00:00:01.000Z',
    payload: { n },
    classification: 'internal',
  };
  return {
    id: uuid(n),
    envelope,
    partitionKey: `repo-test:${envelope.externalEntityId}`,
    sourcePartition: '0',
    offset,
    lane,
    receivedAt: envelope.receivedAt,
  };
}

class Rollback extends Error {
  readonly outcome: unknown;

  constructor(outcome: unknown) {
    super('rollback');
    this.outcome = outcome;
  }
}

describe('PgSignalEventsRepository without a database', () => {
  it('refuses a dead letter below three attempts', async () => {
    const result = await new PgSignalEventsRepository().deadLetter(
      { __brand: 'Tx' },
      {
        id: uuid(1),
        kind: 'signal',
        connectorId: 'repo-test',
        externalEventId: 'event-1',
        attempts: 2,
        lastError: 'external_failed',
        firstFailedAt: '2030-01-01T00:00:00.000Z',
        lastFailedAt: '2030-01-01T00:00:00.000Z',
      },
    );
    expect(result.ok).toBe(false);
  });
});

describe.skipIf(!databaseUrl)('PgSignalEventsRepository', () => {
  async function rolledBack<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    const handle = createDatabase({ connectionString: databaseUrl as string });
    try {
      await new PgUnitOfWork(handle.db).run(async (tx) => {
        await setLocalRole(tx, 'ingest');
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

  it('inserts a repeated external event id once', async () => {
    const repository = new PgSignalEventsRepository();
    const outcome = await rolledBack(async (tx) => {
      const first = await repository.insertIfNew(tx, signal(1, 1n));
      return { first, second: await repository.insertIfNew(tx, signal(1, 1n)) };
    });
    expect(outcome.first.ok && outcome.first.value).toBe('inserted');
    expect(outcome.second.ok && outcome.second.value).toBe('duplicate');
  });

  it('never moves a committed offset backwards', async () => {
    const repository = new PgSignalEventsRepository();
    const outcome = await rolledBack(async (tx) => {
      const row = {
        connectorId: 'repo-test',
        partition: '0',
        committedAt: '2030-01-01T00:00:00.000Z',
      };
      await repository.saveCommittedOffset(tx, { ...row, offset: '10' });
      await repository.saveCommittedOffset(tx, { ...row, offset: '4' });
      return repository.status(tx, 'repo-test');
    });
    expect(outcome.ok && outcome.value.committed).toBe('10');
  });

  it('serves the oldest pending event of a partition and drains live before backfill', async () => {
    const repository = new PgSignalEventsRepository();
    const outcome = await rolledBack(async (tx) => {
      await repository.insertIfNew(tx, signal(1, 1n, { eventType: 'incident.created' }));
      await repository.insertIfNew(tx, signal(2, 2n, { eventType: 'severity.escalated' }));
      await repository.insertIfNew(tx, signal(3, 3n, { eventType: 'incident.resolved' }));
      await repository.insertIfNew(tx, signal(4, 4n, { lane: 'backfill', entity: 'incident-2' }));
      const backfillFirst = await repository.nextBatch(tx, 'backfill', 10);
      const live = await repository.nextBatch(tx, 'live', 10);
      return { backfillFirst, live };
    });
    expect(outcome.backfillFirst.ok && outcome.backfillFirst.value).toEqual([]);
    expect(outcome.live.ok && outcome.live.value.map((row) => row.envelope.eventType)).toEqual([
      'incident.created',
    ]);
  });

  it('dead-letters after three attempts and stamps the replay', async () => {
    const repository = new PgSignalEventsRepository();
    const outcome = await rolledBack(async (tx) => {
      await repository.insertIfNew(tx, signal(5, 5n));
      await repository.deadLetter(tx, {
        id: uuid(5),
        kind: 'signal',
        connectorId: 'repo-test',
        externalEventId: 'event-5',
        attempts: 3,
        lastError: 'external_failed',
        firstFailedAt: '2030-01-01T00:00:00.000Z',
        lastFailedAt: '2030-01-01T00:01:00.000Z',
      });
      const requeued = await repository.replay(tx, {
        ids: [uuid(5)],
        at: '2030-01-01T00:02:00.000Z',
      });
      return { requeued, dlq: await repository.listDlq(tx, { includeReplayed: true }) };
    });
    expect(outcome.requeued.ok && outcome.requeued.value).toBe(1);
    expect(outcome.dlq.ok && outcome.dlq.value[0]?.replayedAt).toBe('2030-01-01T00:02:00.000Z');
  });
});
