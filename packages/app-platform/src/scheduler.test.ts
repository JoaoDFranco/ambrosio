// SPDX-License-Identifier: Apache-2.0
import type { AppDeps, Tx, UseCaseContext } from '@ambrosio/app-kit';
import {
  InMemoryUnitOfWork,
  RecordingEventSink,
  StaticSettings,
  StaticToggles,
  newRecordingLogger,
} from '@ambrosio/app-kit/testing';
import { DEFAULT_JOB_SCHEDULES } from '@ambrosio/domain-platform';
import { describe, expect, it } from 'vitest';

import { JobService } from './jobs';
import { SchedulerService } from './scheduler';
import { InMemoryJobRepository, InMemoryJobScheduleRepository } from './testing/jobs-fakes';

const WORKSPACE = '22222222-2222-4222-8222-222222222222';
const REQUEST = '33333333-3333-4333-8333-333333333333';
const TIME_ZONE = 'Europe/Lisbon';

const TX = { __brand: 'Tx' } as Tx;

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

function buildStack(
  clock: AppDeps['clock'],
  toggles?: StaticToggles,
): {
  deps: AppDeps;
  jobsRepo: InMemoryJobRepository;
  schedulesRepo: InMemoryJobScheduleRepository;
  jobService: JobService;
  scheduler: SchedulerService;
} {
  const jobsRepo = new InMemoryJobRepository(clock);
  const schedulesRepo = new InMemoryJobScheduleRepository();
  const deps: AppDeps = {
    clock,
    ids: sequentialIds(),
    uow: new InMemoryUnitOfWork(),
    events: new RecordingEventSink(),
    settings: new StaticSettings(),
    toggles: toggles ?? new StaticToggles(),
    logger: newRecordingLogger(),
  };
  const jobService = new JobService(deps, { jobs: jobsRepo });
  for (const entry of DEFAULT_JOB_SCHEDULES) {
    jobService.register(entry.kind, async () => Promise.resolve({ ok: true, value: undefined }));
  }
  const scheduler = new SchedulerService(deps, {
    schedules: schedulesRepo,
    jobs: jobService,
    timeZone: TIME_ZONE,
  });
  return { deps, jobsRepo, schedulesRepo, jobService, scheduler };
}

describe('SchedulerService tick', () => {
  it('enqueues sweep.daily once at 05:00 Europe/Lisbon and a second tick enqueues nothing', async () => {
    const { clock, set } = mutableClock('2026-06-15T03:59:00.000Z');
    const { jobsRepo, scheduler } = buildStack(clock);
    expect(await scheduler.ensureDefaults(ctx)).toEqual({ ok: true, value: undefined });
    set('2026-06-15T04:00:00.000Z');
    const first = await scheduler.tick(ctx);
    expect(first.ok).toBe(true);
    if (!first.ok) {
      return;
    }
    expect(first.value.enqueued).toContain('sweep.daily');
    expect(jobsRepo.all().filter((job) => job.kind === 'sweep.daily')).toHaveLength(1);
    const second = await scheduler.tick(ctx);
    expect(second.ok).toBe(true);
    if (!second.ok) {
      return;
    }
    expect(second.value.enqueued.filter((kind) => kind === 'sweep.daily')).toHaveLength(0);
    expect(jobsRepo.all().filter((job) => job.kind === 'sweep.daily')).toHaveLength(1);
  });

  it('advances improver.weekly without enqueueing when improver.enabled is off', async () => {
    const { clock } = mutableClock('2026-06-14T20:00:00.000Z');
    const toggles = new StaticToggles({ 'improver.enabled': 'off' });
    const { schedulesRepo, scheduler } = buildStack(clock, toggles);
    await scheduler.ensureDefaults(ctx);
    const rows = await schedulesRepo.list(TX);
    const improver = rows.find((row) => row.kind === 'improver.weekly');
    expect(improver).toBeDefined();
    if (improver === undefined) {
      return;
    }
    await schedulesRepo.advance(
      TX,
      'improver.weekly',
      new Date('2026-06-07T20:00:00.000Z'),
      new Date('2026-06-14T19:00:00.000Z'),
    );
    const report = await scheduler.tick(ctx);
    expect(report.ok).toBe(true);
    if (!report.ok) {
      return;
    }
    expect(report.value.skippedToggle).toContain('improver.weekly');
    expect(report.value.enqueued).not.toContain('improver.weekly');
    expect(report.value.advanced).toContain('improver.weekly');
  });

  it('collapses missed runs into one enqueue and ensureDefaults creates one schedule per scheduled kind', async () => {
    const { clock } = mutableClock('2026-06-20T12:00:00.000Z');
    const { jobsRepo, schedulesRepo, scheduler } = buildStack(clock);
    const ensured = await scheduler.ensureDefaults(ctx);
    expect(ensured.ok).toBe(true);
    const rows = await schedulesRepo.list(TX);
    expect(rows).toHaveLength(DEFAULT_JOB_SCHEDULES.length);
    expect(rows.map((row) => row.kind)).not.toContain('dream.wake_catchup');
    await schedulesRepo.advance(
      TX,
      'digest.daily',
      new Date('2026-06-10T07:30:00.000Z'),
      new Date('2026-06-18T07:30:00.000Z'),
    );
    const ticked = await scheduler.tick(ctx);
    expect(ticked.ok).toBe(true);
    if (!ticked.ok) {
      return;
    }
    expect(ticked.value.enqueued.filter((kind) => kind === 'digest.daily')).toHaveLength(1);
    expect(jobsRepo.all().filter((job) => job.kind === 'digest.daily')).toHaveLength(1);
  });
});
