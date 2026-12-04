// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { isOk } from '@ambrosio/kernel';

import { createDatabase } from './db.js';
import { compileClaimSelect, PgJobQueue } from './job-queue.js';
import { PgUnitOfWork } from './unit-of-work.js';

const configuredTestUrl = process.env.AMBROSIO_TEST_DATABASE_URL;

describe('PgJobQueue claim SQL', () => {
  it('uses FOR UPDATE SKIP LOCKED and only selects queued or retry_wait jobs whose run_at is due', () => {
    const handle = createDatabase({ connectionString: 'postgres://u:p@127.0.0.1:5432/x' });
    const now = new Date('2026-06-01T00:00:00.000Z');
    const compiled = compileClaimSelect(handle.db, { workerId: 'w', limit: 3, now });
    expect(compiled.sql).toContain('for update skip locked');
    expect(compiled.sql).toContain('run_at');
    expect(compiled.parameters).toContain('queued');
    expect(compiled.parameters).toContain('retry_wait');
    void handle.close();
  });
});

const dbDescribe = configuredTestUrl ? describe : describe.skip;

async function deleteJobsByDedupeKey(
  db: ReturnType<typeof createDatabase>['db'],
  dedupeKey: string,
): Promise<void> {
  await db.deleteFrom('public.job').where('dedupe_key', '=', dedupeKey).execute();
}

dbDescribe('[db] PgJobQueue', () => {
  it('returns the existing job on dedupe conflict without inserting a duplicate', async () => {
    const handle = createDatabase({ connectionString: configuredTestUrl as string });
    const uow = new PgUnitOfWork(handle.db);
    const queue = new PgJobQueue(handle.db);
    const dedupeKey = `dedupe-${Date.now()}`;
    try {
      const first = await uow.run((tx) =>
        queue.enqueue(tx, {
          kind: 'sweep.daily',
          payload: { first: true },
          dedupeKey,
          maxAttempts: 5,
        }),
      );
      expect(first.ok).toBe(true);
      if (!first.ok) {
        return;
      }
      expect(first.value.deduplicated).toBe(false);

      const second = await uow.run((tx) =>
        queue.enqueue(tx, {
          kind: 'sweep.daily',
          payload: { second: true },
          dedupeKey,
          maxAttempts: 5,
        }),
      );
      expect(second.ok).toBe(true);
      if (!second.ok) {
        return;
      }
      expect(second.value.deduplicated).toBe(true);
      expect(second.value.jobId).toBe(first.value.jobId);

      const rows = await handle.db
        .selectFrom('public.job')
        .select('id')
        .where('dedupe_key', '=', dedupeKey)
        .execute();
      expect(rows).toHaveLength(1);
    } finally {
      await deleteJobsByDedupeKey(handle.db, dedupeKey);
      await handle.close();
    }
  });

  it('never returns the same job to two concurrent claims and rejects complete from another worker', async () => {
    const handle = createDatabase({ connectionString: configuredTestUrl as string });
    const uow = new PgUnitOfWork(handle.db);
    const queue = new PgJobQueue(handle.db);
    const dedupeKey = `claim-${Date.now()}`;
    try {
      await uow.run((tx) =>
        queue.enqueue(tx, {
          kind: 'digest.daily',
          payload: { run: true },
          dedupeKey,
          maxAttempts: 5,
          runAt: new Date(0),
        }),
      );

      const now = new Date();
      const [first, second] = await Promise.all([
        queue.claim({ workerId: 'worker-a', limit: 1, now, leaseSeconds: 300 }),
        queue.claim({ workerId: 'worker-b', limit: 1, now, leaseSeconds: 300 }),
      ]);
      expect(first.ok).toBe(true);
      expect(second.ok).toBe(true);
      if (!first.ok || !second.ok) {
        return;
      }
      const ids = [...first.value, ...second.value].map((job) => job.id);
      expect(ids).toHaveLength(1);
      expect(new Set(ids).size).toBe(1);

      const jobId = ids[0];
      if (jobId === undefined) {
        return;
      }
      const conflict = await queue.complete(jobId, 'worker-b');
      expect(conflict.ok).toBe(false);
      if (!conflict.ok) {
        expect(conflict.error.code).toBe('conflict');
      }
    } finally {
      await deleteJobsByDedupeKey(handle.db, dedupeKey);
      await handle.close();
    }
  });

  it('reclaims running jobs whose lease_expires_at is in the past without changing attempts', async () => {
    const handle = createDatabase({ connectionString: configuredTestUrl as string });
    const uow = new PgUnitOfWork(handle.db);
    const queue = new PgJobQueue(handle.db);
    const dedupeKey = `lease-${Date.now()}`;
    try {
      const enqueued = await uow.run((tx) =>
        queue.enqueue(tx, {
          kind: 'prsync.poll',
          payload: {},
          dedupeKey,
          maxAttempts: 5,
          runAt: new Date(0),
        }),
      );
      expect(enqueued.ok).toBe(true);
      if (!enqueued.ok) {
        return;
      }
      const past = new Date(Date.now() - 60_000);
      const claimed = await queue.claim({
        workerId: 'worker-lease',
        limit: 1,
        now: past,
        leaseExpiresAt: new Date(past.getTime() + 1_000),
      });
      expect(claimed.ok).toBe(true);
      if (!claimed.ok || claimed.value.length === 0) {
        return;
      }
      const jobId = claimed.value[0]?.id;
      if (jobId === undefined) {
        return;
      }
      const before = await handle.db
        .selectFrom('public.job')
        .select(['attempts', 'status'])
        .where('id', '=', jobId)
        .executeTakeFirstOrThrow();

      const reclaimed = await queue.reclaimExpired(new Date());
      expect(reclaimed.ok).toBe(true);
      if (isOk(reclaimed)) {
        expect(reclaimed.value).toBeGreaterThanOrEqual(1);
      }

      const after = await handle.db
        .selectFrom('public.job')
        .select(['attempts', 'status'])
        .where('id', '=', jobId)
        .executeTakeFirstOrThrow();
      expect(after.attempts).toBe(before.attempts);
      expect(after.status).toBe('queued');
    } finally {
      await deleteJobsByDedupeKey(handle.db, dedupeKey);
      await handle.close();
    }
  });
});
