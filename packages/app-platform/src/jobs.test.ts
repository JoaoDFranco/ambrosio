// SPDX-License-Identifier: Apache-2.0
import type { AppDeps, Tx, UnitOfWork, UseCaseContext } from '@ambrosio/app-kit';
import {
  InMemoryUnitOfWork,
  RecordingEventSink,
  StaticSettings,
  StaticToggles,
  newRecordingLogger,
} from '@ambrosio/app-kit/testing';
import { JOB_MAX_ATTEMPTS } from '@ambrosio/domain-platform';
import { appError, type Result, err, ok } from '@ambrosio/kernel';
import { describe, expect, it } from 'vitest';

import { LONG_RUNNING_LEASE_SECONDS, JobService } from './jobs';
import { InMemoryJobRepository } from './testing/jobs-fakes';

const WORKSPACE = '22222222-2222-4222-8222-222222222222';
const REQUEST = '33333333-3333-4333-8333-333333333333';

const ctx: UseCaseContext = {
  actor: 'test.actor',
  workspaceId: WORKSPACE,
  requestId: REQUEST,
};

function mutableClock(startIso: string): { clock: AppDeps['clock']; set: (iso: string) => void } {
  let current = new Date(startIso);
  return {
    clock: { now: () => new Date(current.getTime()) },
    set: (iso: string) => {
      current = new Date(iso);
    },
  };
}

function sequentialIds(): AppDeps['ids'] {
  let counter = 0;
  return {
    next: () => {
      counter += 1;
      return `00000000-0000-4000-8000-${String(counter).padStart(12, '0')}`;
    },
  };
}

function buildDeps(clock: AppDeps['clock'], toggles?: StaticToggles): AppDeps {
  return {
    clock,
    ids: sequentialIds(),
    uow: new InMemoryUnitOfWork(),
    events: new RecordingEventSink(),
    settings: new StaticSettings(),
    toggles: toggles ?? new StaticToggles(),
    logger: newRecordingLogger(),
  };
}

function noopHandler(): () => Promise<Result<void>> {
  return () => Promise.resolve(ok(undefined));
}

describe('JobService enqueue dedupe', () => {
  it('returns the existing active job for the same dedupe key and creates no duplicate', async () => {
    const { clock } = mutableClock('2026-01-01T12:00:00.000Z');
    const jobsRepo = new InMemoryJobRepository(clock);
    const deps = buildDeps(clock);
    const service = new JobService(deps, { jobs: jobsRepo });
    service.register('sweep.daily', noopHandler());

    const first = await service.enqueue(ctx, {
      kind: 'sweep.daily',
      payload: { pass: 1 },
      dedupeKey: 'sweep.daily@2026-01-01T05:00:00.000Z',
    });
    const second = await service.enqueue(ctx, {
      kind: 'sweep.daily',
      payload: { pass: 2 },
      dedupeKey: 'sweep.daily@2026-01-01T05:00:00.000Z',
    });
    expect(first.ok && second.ok).toBe(true);
    if (!first.ok || !second.ok) {
      return;
    }
    expect(second.value.id).toBe(first.value.id);
    expect(jobsRepo.all()).toHaveLength(1);
  });
});

describe('JobService retries and handler failures', () => {
  it('moves retryable failures to retry_wait with backoff and becomes dead after max attempts', async () => {
    const { clock, set } = mutableClock('2026-01-01T12:00:00.000Z');
    const jobsRepo = new InMemoryJobRepository(clock);
    const deps = buildDeps(clock);
    const service = new JobService(deps, { jobs: jobsRepo });
    let calls = 0;
    service.register('sweep.daily', () => {
      calls += 1;
      return Promise.resolve(err(appError('unavailable', 'upstream down')));
    });

    await service.enqueue(ctx, {
      kind: 'sweep.daily',
      payload: {},
      dedupeKey: 'run-1',
      runAt: new Date('2026-01-01T11:00:00.000Z'),
    });

    for (let attempt = 0; attempt < JOB_MAX_ATTEMPTS; attempt += 1) {
      const outcome = await service.runNext('worker-a');
      expect(outcome.ok).toBe(true);
      if (!outcome.ok || outcome.value === null) {
        return;
      }
      if (outcome.value.terminalStatus === 'retry_wait') {
        set(outcome.value.job.runAt.toISOString());
      }
    }
    const final = await service.runNext('worker-a');
    expect(final.ok).toBe(true);
    if (!final.ok || final.value === null) {
      return;
    }
    expect(final.value.terminalStatus).toBe('dead');
    expect(calls).toBe(JOB_MAX_ATTEMPTS);
  });

  it('sends unknown_outcome to dead with needs_human and never retries; thrown handlers go dead without escaping', async () => {
    const { clock } = mutableClock('2026-01-01T12:00:00.000Z');
    const jobsRepo = new InMemoryJobRepository(clock);
    const deps = buildDeps(clock);
    const service = new JobService(deps, { jobs: jobsRepo });

    service.register('dream.wake_catchup', () =>
      Promise.resolve(err(appError('unknown_outcome', 'model returned nothing'))),
    );
    await service.enqueue(ctx, {
      kind: 'dream.wake_catchup',
      payload: {},
      dedupeKey: 'dream-1',
      runAt: new Date('2026-01-01T11:00:00.000Z'),
    });
    const unknown = await service.runNext('worker-a');
    expect(unknown.ok).toBe(true);
    if (!unknown.ok || unknown.value === null) {
      return;
    }
    expect(unknown.value.terminalStatus).toBe('dead');
    expect(unknown.value.job.lastError?.code).toBe('unknown_outcome');
    const retry = await service.runNext('worker-a');
    expect(retry.ok).toBe(true);
    if (!retry.ok) {
      return;
    }
    expect(retry.value).toBe(null);

    service.register('catalogue.sync', () => Promise.reject(new Error('boom')));
    await service.enqueue(ctx, {
      kind: 'catalogue.sync',
      payload: {},
      dedupeKey: 'cat-1',
      runAt: new Date('2026-01-01T11:00:00.000Z'),
    });
    const thrown = await service.runNext('worker-b');
    expect(thrown.ok).toBe(true);
    if (!thrown.ok || thrown.value === null) {
      return;
    }
    expect(thrown.value.terminalStatus).toBe('dead');
    expect(thrown.value.job.lastError?.code).toBe('invariant_violated');
  });
});

describe('JobService toggle gating and lease reclaim', () => {
  it('cancels queued jobs when the gating toggle is off at run time and reclaims expired leases', async () => {
    const { clock, set } = mutableClock('2026-01-01T12:00:00.000Z');
    const jobsRepo = new InMemoryJobRepository(clock);
    const toggles = new StaticToggles({ 'improver.enabled': 'off' });
    const deps = buildDeps(clock, toggles);
    const service = new JobService(deps, { jobs: jobsRepo });
    service.register('improver.weekly', noopHandler());

    await service.enqueue(ctx, {
      kind: 'improver.weekly',
      payload: {},
      dedupeKey: 'imp-1',
      runAt: new Date('2026-01-01T11:00:00.000Z'),
    });
    await service.runNext('worker-a');
    const cancelledRow = jobsRepo.all().find((job) => job.dedupeKey === 'imp-1');
    expect(cancelledRow?.status).toBe('cancelled');
    expect(cancelledRow?.lastError?.code).toBe('toggle_off');

    service.register('sweep.daily', noopHandler());
    const leased = await service.enqueue(ctx, {
      kind: 'sweep.daily',
      payload: {},
      dedupeKey: 'lease-2',
      runAt: new Date('2026-01-01T11:30:00.000Z'),
    });
    expect(leased.ok).toBe(true);
    if (!leased.ok) {
      return;
    }
    await deps.uow.run(async (tx) => {
      const row = await jobsRepo.findById(tx, leased.value.id);
      if (row === null) {
        return;
      }
      await jobsRepo.update(tx, {
        ...row,
        status: 'running',
        leaseExpiresAt: new Date('2026-01-01T11:35:00.000Z'),
      });
    });
    set('2026-01-01T12:10:00.000Z');
    const reclaimed = await service.runNext('worker-a');
    expect(reclaimed.ok).toBe(true);
    if (!reclaimed.ok || reclaimed.value === null) {
      return;
    }
    expect(reclaimed.value.terminalStatus).toBe('succeeded');
  });
});

describe('JobService unknown kinds', () => {
  it('returns unsupported when enqueuing a kind outside the job catalogue', async () => {
    const { clock } = mutableClock('2026-01-01T12:00:00.000Z');
    const service = new JobService(buildDeps(clock), { jobs: new InMemoryJobRepository(clock) });
    const result = await service.enqueue(ctx, {
      kind: 'dream.nightly' as never,
      payload: {},
      dedupeKey: 'nightly-1',
    });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('unsupported');
  });
});

describe('JobService register', () => {
  it('rejects registering the same kind twice', () => {
    const { clock } = mutableClock('2026-01-01T12:00:00.000Z');
    const service = new JobService(buildDeps(clock), { jobs: new InMemoryJobRepository(clock) });
    service.register('sweep.daily', noopHandler());
    expect(() => service.register('sweep.daily', noopHandler())).toThrow();
  });
});

class CountingUnitOfWork implements UnitOfWork {
  private readonly inner = new InMemoryUnitOfWork();
  open = 0;

  async run<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    this.open += 1;
    try {
      return await this.inner.run(fn);
    } finally {
      this.open -= 1;
    }
  }

  async read<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    this.open += 1;
    try {
      return await this.inner.read(fn);
    } finally {
      this.open -= 1;
    }
  }
}

describe('JobService handler execution outside transactions', () => {
  it('runs a handler while no transaction is open and hands it the stored payload', async () => {
    const { clock } = mutableClock('2026-01-01T12:00:00.000Z');
    const jobsRepo = new InMemoryJobRepository(clock);
    const uow = new CountingUnitOfWork();
    const service = new JobService({ ...buildDeps(clock), uow }, { jobs: jobsRepo });
    const seen: { open: number; payload: unknown }[] = [];
    service.register('changeset.gate', (job) => {
      seen.push({ open: uow.open, payload: job.payload });
      return Promise.resolve(ok(undefined));
    });
    await service.enqueue(ctx, {
      kind: 'changeset.gate',
      payload: { changesetId: 'cs-1' },
      dedupeKey: 'cs-1',
      runAt: new Date('2026-01-01T11:00:00.000Z'),
    });

    const outcome = await service.runNext('worker-a');

    expect(outcome.ok && outcome.value?.terminalStatus).toBe('succeeded');
    expect(seen).toEqual([{ open: 0, payload: { changesetId: 'cs-1' } }]);
  });

  it('reports the claimed job before the handler starts', async () => {
    const { clock } = mutableClock('2026-01-01T12:00:00.000Z');
    const service = new JobService(buildDeps(clock), { jobs: new InMemoryJobRepository(clock) });
    const order: string[] = [];
    service.register('sweep.daily', () => {
      order.push('handler');
      return Promise.resolve(ok(undefined));
    });
    await service.enqueue(ctx, {
      kind: 'sweep.daily',
      payload: {},
      dedupeKey: 'claimed-1',
      runAt: new Date('2026-01-01T11:00:00.000Z'),
    });

    await service.runNext('worker-a', { onClaimed: (job) => order.push(`claimed:${job.kind}`) });

    expect(order).toEqual(['claimed:sweep.daily', 'handler']);
  });

  it('passes the abort signal to the handler', async () => {
    const { clock } = mutableClock('2026-01-01T12:00:00.000Z');
    const service = new JobService(buildDeps(clock), { jobs: new InMemoryJobRepository(clock) });
    const controller = new AbortController();
    let received: AbortSignal | undefined;
    service.register('sweep.daily', (_job, _ctx, signal) => {
      received = signal;
      return Promise.resolve(ok(undefined));
    });
    await service.enqueue(ctx, {
      kind: 'sweep.daily',
      payload: {},
      dedupeKey: 'signal-1',
      runAt: new Date('2026-01-01T11:00:00.000Z'),
    });

    await service.runNext('worker-a', { signal: controller.signal });

    expect(received).toBe(controller.signal);
  });
});

describe('JobService finish ownership', () => {
  it('changes nothing when the job was taken over by another worker while the handler ran', async () => {
    const { clock } = mutableClock('2026-01-01T12:00:00.000Z');
    const jobsRepo = new InMemoryJobRepository(clock);
    const deps = buildDeps(clock);
    const service = new JobService(deps, { jobs: jobsRepo });
    service.register('sweep.daily', async () => {
      await deps.uow.run(async (tx) => {
        const row = jobsRepo.all().find((job) => job.dedupeKey === 'owned-1');
        if (row !== undefined) {
          await jobsRepo.update(tx, { ...row, lockedBy: 'worker-b' });
        }
      });
      return ok(undefined);
    });
    await service.enqueue(ctx, {
      kind: 'sweep.daily',
      payload: {},
      dedupeKey: 'owned-1',
      runAt: new Date('2026-01-01T11:00:00.000Z'),
    });

    const outcome = await service.runNext('worker-a');

    expect(outcome.ok && outcome.value?.terminalStatus).toBe('running');
    const row = jobsRepo.all().find((job) => job.dedupeKey === 'owned-1');
    expect(row?.status).toBe('running');
    expect(row?.lockedBy).toBe('worker-b');
  });

  it('changes nothing when the job already finished under a later claim', async () => {
    const { clock } = mutableClock('2026-01-01T12:00:00.000Z');
    const jobsRepo = new InMemoryJobRepository(clock);
    const deps = buildDeps(clock);
    const service = new JobService(deps, { jobs: jobsRepo });
    service.register('sweep.daily', async () => {
      await deps.uow.run(async (tx) => {
        const row = jobsRepo.all().find((job) => job.dedupeKey === 'owned-2');
        if (row !== undefined) {
          await jobsRepo.update(tx, { ...row, status: 'succeeded', lockedBy: null });
        }
      });
      return err(appError('unavailable', 'late failure of a reclaimed job'));
    });
    await service.enqueue(ctx, {
      kind: 'sweep.daily',
      payload: {},
      dedupeKey: 'owned-2',
      runAt: new Date('2026-01-01T11:00:00.000Z'),
    });

    const outcome = await service.runNext('worker-a');

    expect(outcome.ok && outcome.value?.terminalStatus).toBe('succeeded');
    expect(jobsRepo.all().find((job) => job.dedupeKey === 'owned-2')?.lastError).toBe(null);
  });
});

describe('JobService long-running leases and claim exclusion', () => {
  it('claims a changeset.gate job with the 10,800-second lease and keeps 300 seconds for other kinds', async () => {
    const { clock } = mutableClock('2026-01-01T12:00:00.000Z');
    const jobsRepo = new InMemoryJobRepository(clock);
    const service = new JobService(buildDeps(clock), { jobs: jobsRepo });
    const leases = new Map<string, number>();
    const record = (kind: string, dedupeKey: string) => () => {
      const row = jobsRepo.all().find((job) => job.dedupeKey === dedupeKey);
      leases.set(kind, (row?.leaseExpiresAt?.getTime() ?? 0) - clock.now().getTime());
      return Promise.resolve(ok(undefined));
    };
    service.register('changeset.gate', record('changeset.gate', 'gate-lease'));
    service.register('sweep.daily', record('sweep.daily', 'sweep-lease'));
    for (const [kind, dedupeKey] of [
      ['changeset.gate', 'gate-lease'],
      ['sweep.daily', 'sweep-lease'],
    ] as const) {
      await service.enqueue(ctx, {
        kind,
        payload: {},
        dedupeKey,
        runAt: new Date('2026-01-01T11:00:00.000Z'),
      });
    }

    await service.runNext('worker-a');
    await service.runNext('worker-a');

    expect(LONG_RUNNING_LEASE_SECONDS['changeset.gate']).toBe(10_800);
    expect(leases.get('changeset.gate')).toBe(10_800_000);
    expect(leases.get('sweep.daily')).toBe(300_000);
  });

  it('leaves excluded kinds queued while other kinds still run', async () => {
    const { clock } = mutableClock('2026-01-01T12:00:00.000Z');
    const jobsRepo = new InMemoryJobRepository(clock);
    const service = new JobService(buildDeps(clock), { jobs: jobsRepo });
    service.register('changeset.gate', noopHandler());
    service.register('sweep.daily', noopHandler());
    await service.enqueue(ctx, {
      kind: 'changeset.gate',
      payload: {},
      dedupeKey: 'gate-excluded',
      runAt: new Date('2026-01-01T10:00:00.000Z'),
    });
    await service.enqueue(ctx, {
      kind: 'sweep.daily',
      payload: {},
      dedupeKey: 'sweep-allowed',
      runAt: new Date('2026-01-01T11:00:00.000Z'),
    });

    const outcome = await service.runNext('worker-a', { excludeKinds: ['changeset.gate'] });

    expect(outcome.ok && outcome.value?.job.kind).toBe('sweep.daily');
    expect(jobsRepo.all().find((job) => job.dedupeKey === 'gate-excluded')?.status).toBe('queued');
  });
});

describe('JobService worker context', () => {
  it('runs the handler in the workspace named by the run options and in the local default otherwise', async () => {
    const { clock } = mutableClock('2026-01-01T12:00:00.000Z');
    const jobsRepo = new InMemoryJobRepository(clock);
    const service = new JobService(buildDeps(clock), { jobs: jobsRepo });
    const seen: string[] = [];
    service.register('sweep.daily', (_job, jobCtx) => {
      seen.push(jobCtx.workspaceId);
      return Promise.resolve(ok(undefined));
    });
    for (const key of ['a', 'b']) {
      await service.enqueue(ctx, {
        kind: 'sweep.daily',
        payload: {},
        dedupeKey: `ws-${key}`,
        runAt: new Date('2026-01-01T11:00:00.000Z'),
      });
    }

    await service.runNext('worker-a', { workspaceId: WORKSPACE });
    await service.runNext('worker-a');

    expect(seen).toEqual([WORKSPACE, '00000000-0000-4000-8000-000000000001']);
  });

  it('records unsupported on a claimed job whose kind has no registered handler', async () => {
    const { clock } = mutableClock('2026-01-01T12:00:00.000Z');
    const jobsRepo = new InMemoryJobRepository(clock);
    const registered = new JobService(buildDeps(clock), { jobs: jobsRepo });
    registered.register('sweep.daily', noopHandler());
    await registered.enqueue(ctx, {
      kind: 'sweep.daily',
      payload: {},
      dedupeKey: 'orphan',
      runAt: new Date('2026-01-01T11:00:00.000Z'),
    });
    const bare = new JobService(buildDeps(clock), { jobs: jobsRepo });

    const outcome = await bare.runNext('worker-a');

    expect(outcome.ok && outcome.value?.job.lastError?.code).toBe('unsupported');
  });
});
