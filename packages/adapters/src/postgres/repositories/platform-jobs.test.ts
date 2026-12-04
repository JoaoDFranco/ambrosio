// SPDX-License-Identifier: Apache-2.0
import type { Tx } from '@ambrosio/app-kit';
import type { StoredJob } from '@ambrosio/app-platform';
import { describe, expect, it } from 'vitest';

import { createDatabase } from '../db.js';
import { PgUnitOfWork, txOf } from '../unit-of-work.js';
import { PgJobRepository, PgJobScheduleRepository } from './platform-jobs.js';

const databaseUrl = process.env['AMBROSIO_TEST_DATABASE_URL'];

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

describe.skipIf(!databaseUrl)('PgJobRepository and PgJobScheduleRepository', () => {
  async function rolledBack<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    const handle = createDatabase({ connectionString: databaseUrl as string });
    try {
      await new PgUnitOfWork(handle.db).run(async (tx) => {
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

  const runAt = new Date('2030-01-01T00:00:00.000Z');

  it('finds an active job by dedupe key and ignores finished ones', async () => {
    const jobs = new PgJobRepository();
    const outcome = await rolledBack(async (tx) => {
      const inserted = await jobs.insert(tx, {
        id: uuid(1),
        kind: 'repository.test',
        payload: { a: 1 },
        dedupeKey: 'key-1',
        runAt,
        maxAttempts: 3,
      });
      const active = await jobs.findActiveByDedupeKey(tx, 'repository.test', 'key-1');
      if (active !== null) {
        await jobs.update(tx, { ...active, status: 'succeeded' });
      }
      const afterFinish = await jobs.findActiveByDedupeKey(tx, 'repository.test', 'key-1');
      return { inserted, active, afterFinish };
    });
    expect(outcome.inserted.ok).toBe(true);
    expect(outcome.active?.id).toBe(uuid(1));
    expect(outcome.afterFinish).toBeNull();
  });

  it('claims a due job once and honours the kind filter', async () => {
    const jobs = new PgJobRepository();
    const outcome = await rolledBack(async (tx) => {
      await jobs.insert(tx, {
        id: uuid(2),
        kind: 'repository.claim',
        payload: {},
        dedupeKey: null,
        runAt,
        maxAttempts: 3,
      });
      const now = new Date('2030-01-02T00:00:00.000Z');
      const lease = new Date('2030-01-02T00:05:00.000Z');
      const refused = await jobs.claimNext(tx, now, 'worker', lease, () => false);
      const claimed = await jobs.claimNext(
        tx,
        now,
        'worker',
        lease,
        (kind) => kind === 'repository.claim',
      );
      const again = await jobs.claimNext(
        tx,
        now,
        'worker',
        lease,
        (kind) => kind === 'repository.claim',
      );
      return { refused, claimed, again };
    });
    expect(outcome.refused).toBeNull();
    expect(outcome.claimed?.status).toBe('running');
    expect(outcome.claimed?.attempts).toBe(1);
    expect(outcome.again).toBeNull();
  });

  it('keeps an edited schedule when the default is upserted again', async () => {
    const schedules = new PgJobScheduleRepository();
    const outcome = await rolledBack(async (tx) => {
      const base = {
        kind: 'sweep.daily' as const,
        spec: { kind: 'daily' as const, at: '03:00' },
        toggleKey: null,
        timezone: 'UTC',
        enabled: true,
        nextRunAt: runAt,
      };
      await schedules.upsertDefault(tx, base);
      await schedules.advance(tx, 'sweep.daily', runAt, new Date('2030-01-03T00:00:00.000Z'));
      await schedules.upsertDefault(tx, {
        ...base,
        nextRunAt: new Date('2031-01-01T00:00:00.000Z'),
      });
      return (await schedules.list(tx)).find((row) => row.kind === 'sweep.daily');
    });
    expect(outcome?.nextRunAt?.toISOString()).toBe('2030-01-03T00:00:00.000Z');
  });

  it('hands a due job to only one of two sessions that claim at the same time', async () => {
    const first = createDatabase({ connectionString: databaseUrl as string });
    const second = createDatabase({ connectionString: databaseUrl as string });
    const jobs = new PgJobRepository();
    const kind = 'repository.skip-locked';
    const now = new Date('2030-01-02T00:00:00.000Z');
    const lease = new Date('2030-01-02T00:05:00.000Z');
    const claimable = (candidate: string): boolean => candidate === kind;
    try {
      await new PgUnitOfWork(first.db).run((tx) =>
        jobs.insert(tx, {
          id: uuid(30),
          kind,
          payload: {},
          dedupeKey: null,
          runAt,
          maxAttempts: 3,
        }),
      );
      let firstClaim: StoredJob | null = null;
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let markClaimed: () => void = () => undefined;
      const claimed = new Promise<void>((resolve) => {
        markClaimed = resolve;
      });
      const firstSession = new PgUnitOfWork(first.db)
        .run(async (tx) => {
          firstClaim = await jobs.claimNext(tx, now, 'worker-1', lease, claimable);
          markClaimed();
          await held;
          throw new Rollback(null);
        })
        .catch((error: unknown) => {
          if (!(error instanceof Rollback)) {
            throw error;
          }
        });
      await claimed;
      const secondClaim = await new PgUnitOfWork(second.db).run((tx) =>
        jobs.claimNext(tx, now, 'worker-2', lease, claimable),
      );
      release();
      await firstSession;
      expect((firstClaim as StoredJob | null)?.id).toBe(uuid(30));
      expect(secondClaim).toBeNull();
    } finally {
      await new PgUnitOfWork(first.db).run(async (tx) => {
        await txOf(tx).deleteFrom('public.job').where('kind', '=', kind).execute();
      });
      await first.close();
      await second.close();
    }
  });
});
