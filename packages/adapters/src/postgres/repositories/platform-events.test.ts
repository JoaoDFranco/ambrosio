// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Tx } from '@ambrosio/app-kit';
import { encodeCursor } from '@ambrosio/kernel';
import { describe, expect, it } from 'vitest';

import { createDatabase } from '../db.js';
import { PgUnitOfWork, txOf } from '../unit-of-work.js';
import { PgEventLogRepository } from './platform-events.js';

const databaseUrl = process.env['AMBROSIO_TEST_DATABASE_URL'];
const here = dirname(fileURLToPath(import.meta.url));

class Rollback extends Error {
  readonly outcome: unknown;

  constructor(outcome: unknown) {
    super('rollback');
    this.outcome = outcome;
  }
}

describe('PgEventLogRepository source', () => {
  it('never inserts into the event table', () => {
    const source = readFileSync(join(here, 'platform-events.ts'), 'utf8');
    expect(source).not.toMatch(/insertInto\(\s*'public\.event'/);
    expect(source).not.toMatch(/updateTable|deleteFrom/);
  });

  it('rejects a cursor from the other direction before querying', async () => {
    const repository = new PgEventLogRepository();
    const ascending = encodeCursor({ dir: 'asc', seq: '10' });
    const result = await repository.listNewestFirst({ __brand: 'Tx' }, {}, ascending, 10);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('validation_failed');
    }
  });

  it('rejects a cursor whose sequence is not numeric', async () => {
    const repository = new PgEventLogRepository();
    const result = await repository.list(
      { __brand: 'Tx' },
      {},
      encodeCursor({ dir: 'asc', seq: 'abc' }),
      10,
    );
    expect(result.ok).toBe(false);
  });
});

describe.skipIf(!databaseUrl)('PgEventLogRepository', () => {
  async function seeded<T>(count: number, fn: (tx: Tx) => Promise<T>): Promise<T> {
    const handle = createDatabase({ connectionString: databaseUrl as string });
    const uow = new PgUnitOfWork(handle.db);
    try {
      await uow.run(async (tx) => {
        const trx = txOf(tx);
        for (let index = 0; index < count; index += 1) {
          await trx
            .insertInto('public.event')
            .values({
              type: 'work.created',
              aggregate: 'repository-test',
              aggregate_id: 'aggregate-1',
              payload: JSON.stringify({ index }),
              actor: 'tests',
              occurred_at: new Date('2030-01-01T00:00:00.000Z'),
            })
            .execute();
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

  it('pages oldest first and newest first with keyset cursors', async () => {
    const repository = new PgEventLogRepository();
    const outcome = await seeded(5, async (tx) => {
      const filter = { aggregate: 'repository-test' };
      const first = await repository.list(tx, filter, null, 2);
      const second = first.ok
        ? await repository.list(tx, filter, first.value.nextCursor, 2)
        : first;
      const newest = await repository.listNewestFirst(tx, filter, null, 2);
      return { first, second, newest };
    });
    expect(outcome.first.ok && outcome.first.value.items).toHaveLength(2);
    expect(outcome.second.ok && outcome.second.value.items).toHaveLength(2);
    if (outcome.first.ok && outcome.second.ok && outcome.newest.ok) {
      const ascending = [...outcome.first.value.items, ...outcome.second.value.items];
      expect(ascending.map((item) => (item.payload as { index: number }).index)).toEqual([
        0, 1, 2, 3,
      ]);
      expect((outcome.newest.value.items[0]?.payload as { index: number }).index).toBe(4);
    }
  });

  it('caps the page size at 200', async () => {
    const repository = new PgEventLogRepository();
    const outcome = await seeded(205, (tx) =>
      repository.list(tx, { aggregate: 'repository-test' }, null, 1000),
    );
    expect(outcome.ok && outcome.value.items).toHaveLength(200);
    expect(outcome.ok && outcome.value.nextCursor).not.toBeNull();
  });

  it('rejects an ascending cursor on the newest-first listing', async () => {
    const repository = new PgEventLogRepository();
    const outcome = await seeded(3, async (tx) => {
      const first = await repository.list(tx, { aggregate: 'repository-test' }, null, 1);
      return first.ok && first.value.nextCursor !== null
        ? repository.listNewestFirst(tx, {}, first.value.nextCursor, 1)
        : first;
    });
    expect(outcome.ok).toBe(false);
  });
});
