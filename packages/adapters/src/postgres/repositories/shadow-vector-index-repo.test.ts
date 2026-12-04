// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from 'node:crypto';

import type { Tx } from '@ambrosio/app-kit';
import { sql } from 'kysely';
import { describe, expect, it } from 'vitest';

import { txOf } from '../unit-of-work.js';

import { seedSource, seedWorkspace } from './knowledge-db-test.js';
import { databaseTestsConfigured, rolledBackAs, setLocalRole } from './repository-db-test.js';
import { PgIngestQueue, PgVectorIndexRegistry } from './shadow-vector-index-repo.js';

const NOW = '2026-06-01T10:00:00.000Z';
const SOON = '2026-06-01T10:05:00.000Z';

describe.skipIf(!databaseTestsConfigured())('PgVectorIndexRegistry', () => {
  const registry = new PgVectorIndexRegistry();

  async function shadow(tx: Tx, workspaceId: string, profile: string): Promise<string> {
    const id = randomUUID();
    const created = await registry.createShadow(tx, {
      id,
      workspaceId,
      modelProfile: profile,
      storage: 'halfvec',
    });
    if (!created.ok) {
      throw new Error(created.error.message);
    }
    return id;
  }

  it('creates a shadow index that is not active until it is swapped in', async () => {
    const outcome = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'shadow');
      await setLocalRole(tx, 'review');
      const id = await shadow(tx, workspaceId, 'local-small');
      const active = await registry.active(tx, workspaceId);
      return { id, active };
    });
    expect(outcome.active.ok && outcome.active.value).toBeNull();
  });

  it('swaps the active index atomically and leaves a single active row', async () => {
    const outcome = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'shadow');
      await setLocalRole(tx, 'review');
      const first = await shadow(tx, workspaceId, 'local-small');
      await registry.setStatus(tx, first, 'evaluating');
      const bootstrap = await registry.swap(tx, { workspaceId, promoteId: first, retireId: null });
      const second = await shadow(tx, workspaceId, 'local-large');
      await registry.setStatus(tx, second, 'evaluating');
      const swapped = await registry.swap(tx, { workspaceId, promoteId: second, retireId: first });
      const active = await registry.active(tx, workspaceId);
      const retired = await registry.latestRetired(tx, workspaceId);
      return { first, second, bootstrap, swapped, active, retired };
    });
    expect(outcome.bootstrap.ok && outcome.swapped.ok).toBe(true);
    expect(outcome.active.ok && outcome.active.value?.id).toBe(outcome.second);
    expect(outcome.retired.ok && outcome.retired.value?.id).toBe(outcome.first);
    expect(outcome.retired.ok && outcome.retired.value?.status).toBe('retired');
  });

  it('refuses a swap that names the wrong active index and changes nothing', async () => {
    const outcome = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'shadow');
      await setLocalRole(tx, 'review');
      const first = await shadow(tx, workspaceId, 'local-small');
      await registry.setStatus(tx, first, 'evaluating');
      await registry.swap(tx, { workspaceId, promoteId: first, retireId: null });
      const candidate = await shadow(tx, workspaceId, 'local-large');
      await registry.setStatus(tx, candidate, 'evaluating');
      const wrong = await registry.swap(tx, {
        workspaceId,
        promoteId: candidate,
        retireId: randomUUID(),
      });
      const unseeded = await registry.swap(tx, {
        workspaceId,
        promoteId: candidate,
        retireId: null,
      });
      const notReady = await registry.swap(tx, {
        workspaceId,
        promoteId: await shadow(tx, workspaceId, 'building'),
        retireId: first,
      });
      const active = await registry.active(tx, workspaceId);
      return { first, wrong, unseeded, notReady, active };
    });
    expect(!outcome.wrong.ok && outcome.wrong.error.code).toBe('conflict');
    expect(!outcome.unseeded.ok && outcome.unseeded.error.code).toBe('conflict');
    expect(!outcome.notReady.ok && outcome.notReady.error.code).toBe('conflict');
    expect(outcome.active.ok && outcome.active.value?.id).toBe(outcome.first);
  });

  it('keeps a rejected shadow out of rollback and restores the previous index on rollback', async () => {
    const outcome = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'shadow');
      await setLocalRole(tx, 'review');
      const first = await shadow(tx, workspaceId, 'local-small');
      await registry.setStatus(tx, first, 'evaluating');
      await registry.swap(tx, { workspaceId, promoteId: first, retireId: null });
      const second = await shadow(tx, workspaceId, 'local-large');
      await registry.setStatus(tx, second, 'evaluating');
      await registry.swap(tx, { workspaceId, promoteId: second, retireId: first });
      const rejected = await shadow(tx, workspaceId, 'local-bad');
      await registry.setStatus(tx, rejected, 'rejected');
      const latest = await registry.latestRetired(tx, workspaceId);
      const rollback = await registry.swap(tx, { workspaceId, promoteId: first, retireId: second });
      const active = await registry.active(tx, workspaceId);
      const reject = await registry.swap(tx, { workspaceId, promoteId: rejected, retireId: first });
      return { first, rejected, latest, rollback, active, reject };
    });
    expect(outcome.latest.ok && outcome.latest.value?.status).toBe('retired');
    expect(outcome.rollback.ok).toBe(true);
    expect(outcome.active.ok && outcome.active.value?.id).toBe(outcome.first);
    expect(!outcome.reject.ok && outcome.reject.error.code).toBe('conflict');
  });

  it('reports a rejected index as rejected and refuses unknown ids', async () => {
    const outcome = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'shadow');
      await setLocalRole(tx, 'review');
      const id = await shadow(tx, workspaceId, 'local-bad');
      const rejected = await registry.setStatus(tx, id, 'rejected');
      const missing = await registry.setStatus(tx, randomUUID(), 'active');
      return { rejected, missing };
    });
    expect(outcome.rejected.ok).toBe(true);
    expect(!outcome.missing.ok && outcome.missing.error.code).toBe('not_found');
  });
});

describe.skipIf(!databaseTestsConfigured())('PgIngestQueue', () => {
  const queue = new PgIngestQueue();

  async function enqueue(
    tx: Tx,
    workspaceId: string,
    sourceId: string,
    lane: 'live' | 'backfill',
    originKey: string,
  ): Promise<string> {
    const seq = await queue.nextSeq(tx, workspaceId, originKey);
    if (!seq.ok) {
      throw new Error(seq.error.message);
    }
    const id = randomUUID();
    const queued = await queue.enqueue(tx, {
      id,
      workspaceId,
      lane,
      originKey,
      sourceId,
      seq: seq.value,
    });
    if (!queued.ok) {
      throw new Error(queued.error.message);
    }
    return id;
  }

  it('numbers jobs per origin key starting at zero', async () => {
    const outcome = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'ingest');
      const source = await seedSource(tx, workspaceId);
      await setLocalRole(tx, 'ingest');
      const before = await queue.nextSeq(tx, workspaceId, 'repo:a');
      await enqueue(tx, workspaceId, source.id, 'live', 'repo:a');
      await enqueue(tx, workspaceId, source.id, 'live', 'repo:a');
      const after = await queue.nextSeq(tx, workspaceId, 'repo:a');
      const other = await queue.nextSeq(tx, workspaceId, 'repo:b');
      return { before, after, other };
    });
    expect(outcome.before.ok && outcome.before.value).toBe(0);
    expect(outcome.after.ok && outcome.after.value).toBe(2);
    expect(outcome.other.ok && outcome.other.value).toBe(0);
  });

  it('claims live jobs before backfill and backfill only when no live job is due', async () => {
    const outcome = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'ingest');
      const source = await seedSource(tx, workspaceId);
      await setLocalRole(tx, 'ingest');
      const liveJob = await enqueue(tx, workspaceId, source.id, 'live', 'live:a');
      await enqueue(tx, workspaceId, source.id, 'backfill', 'old:a');
      await enqueue(tx, workspaceId, source.id, 'backfill', 'old:b');
      await enqueue(tx, workspaceId, source.id, 'backfill', 'old:c');
      const first = await queue.claimNext(tx, { workspaceId, now: NOW, maxBackfill: 2 });
      const second = await queue.claimNext(tx, { workspaceId, now: NOW, maxBackfill: 2 });
      const third = await queue.claimNext(tx, { workspaceId, now: NOW, maxBackfill: 2 });
      return { liveJob, first, second, third };
    });
    expect(outcome.first.ok && outcome.first.value.map((job) => job.id)).toEqual([outcome.liveJob]);
    expect(outcome.second.ok && outcome.second.value).toHaveLength(2);
    expect(outcome.second.ok && outcome.second.value.every((job) => job.lane === 'backfill')).toBe(
      true,
    );
    expect(outcome.third.ok && outcome.third.value).toHaveLength(1);
  });

  it('runs one origin in sequence order and never claims a job twice', async () => {
    const outcome = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'ingest');
      const source = await seedSource(tx, workspaceId);
      await setLocalRole(tx, 'ingest');
      const head = await enqueue(tx, workspaceId, source.id, 'live', 'repo:a');
      const next = await enqueue(tx, workspaceId, source.id, 'live', 'repo:a');
      const first = await queue.claimNext(tx, { workspaceId, now: NOW, maxBackfill: 0 });
      const blocked = await queue.claimNext(tx, { workspaceId, now: NOW, maxBackfill: 0 });
      await queue.complete(tx, head);
      const second = await queue.claimNext(tx, { workspaceId, now: NOW, maxBackfill: 0 });
      return { head, next, first, blocked, second };
    });
    expect(outcome.first.ok && outcome.first.value.map((job) => job.id)).toEqual([outcome.head]);
    expect(outcome.blocked.ok && outcome.blocked.value).toEqual([]);
    expect(outcome.second.ok && outcome.second.value.map((job) => job.id)).toEqual([outcome.next]);
  });

  it('delays a failed job until its retry time and counts the attempt', async () => {
    const outcome = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'ingest');
      const source = await seedSource(tx, workspaceId);
      await setLocalRole(tx, 'ingest');
      const id = await enqueue(tx, workspaceId, source.id, 'live', 'repo:a');
      await queue.claimNext(tx, { workspaceId, now: NOW, maxBackfill: 0 });
      const recorded = await queue.recordAttempt(tx, {
        jobId: id,
        attempt: 1,
        error: 'external_failed',
        nextAt: SOON,
      });
      const early = await queue.claimNext(tx, { workspaceId, now: NOW, maxBackfill: 0 });
      const due = await queue.claimNext(tx, { workspaceId, now: SOON, maxBackfill: 0 });
      return { id, recorded, early, due };
    });
    expect(outcome.recorded.ok).toBe(true);
    expect(outcome.early.ok && outcome.early.value).toEqual([]);
    expect(outcome.due.ok && outcome.due.value[0]?.attempts).toBe(1);
  });

  it('dead-letters a job after three failures and replays it from its stage', async () => {
    const outcome = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'ingest');
      const source = await seedSource(tx, workspaceId);
      await setLocalRole(tx, 'ingest');
      const id = await enqueue(tx, workspaceId, source.id, 'live', 'repo:a');
      const dead = {
        jobId: id,
        stage: 'embed_batch',
        error: 'external_failed' as const,
        payloadRef: 'blob:abc',
        at: SOON,
      };
      await queue.recordAttempt(tx, {
        jobId: id,
        attempt: 2,
        error: 'external_failed',
        nextAt: NOW,
      });
      const early = await queue.deadLetter(tx, dead);
      await queue.recordAttempt(tx, {
        jobId: id,
        attempt: 3,
        error: 'external_failed',
        nextAt: NOW,
      });
      const done = await queue.deadLetter(tx, dead);
      const claimable = await queue.claimNext(tx, { workspaceId, now: SOON, maxBackfill: 0 });
      const listed = await sql<{
        id: string;
      }>`SELECT id FROM work.ingest_dlq WHERE job_id = ${id}::uuid`.execute(txOf(tx));
      const dlqId = listed.rows[0]?.id ?? '';
      const replayed = await queue.replay(tx, [dlqId]);
      const again = await queue.replay(tx, [dlqId]);
      const retried = await queue.claimNext(tx, { workspaceId, now: SOON, maxBackfill: 0 });
      return { id, early, done, claimable, listed, replayed, again, retried };
    });
    expect(!outcome.early.ok && outcome.early.error.code).toBe('validation_failed');
    expect(outcome.done.ok).toBe(true);
    expect(outcome.listed.rows).toHaveLength(1);
    expect(outcome.claimable.ok && outcome.claimable.value).toEqual([]);
    expect(outcome.replayed.ok && outcome.replayed.value).toBe(1);
    expect(outcome.again.ok && outcome.again.value).toBe(0);
    expect(outcome.retried.ok && outcome.retried.value[0]?.attempts).toBe(0);
  });

  it('refuses job writes from a pool without ingest rights', async () => {
    const outcome = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'ingest');
      const source = await seedSource(tx, workspaceId);
      await setLocalRole(tx, 'read');
      return queue.enqueue(tx, {
        id: randomUUID(),
        workspaceId,
        lane: 'live',
        originKey: 'repo:a',
        sourceId: source.id,
        seq: 0,
      });
    });
    expect(!outcome.ok && outcome.error.code).toBe('forbidden');
  });
});
