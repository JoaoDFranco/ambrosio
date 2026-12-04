// SPDX-License-Identifier: Apache-2.0
import type { ToggleReader, UseCaseContext } from '@ambrosio/app-kit';
import { StaticSettings } from '@ambrosio/app-kit/testing';
import type { EnqueueRequest, JobService } from '@ambrosio/app-platform';
import { nextRunAt } from '@ambrosio/domain-platform';
import { ok, type Result } from '@ambrosio/kernel';
import { JOB_KINDS, type ToggleKey, type ToggleMode } from '@ambrosio/schemas';
import { describe, expect, it } from 'vitest';

import { TestClock } from '../http/test-support.js';
import {
  DEFAULT_SCHEDULES,
  DREAM_MISSED_WINDOW_HOURS,
  MAINTENANCE_TASKS,
  enqueueWakeCatchupIfMissed,
  schedulesFromSettings,
  type LastDreamPass,
} from './schedules.js';

const ctx: UseCaseContext = { actor: 'job.worker', workspaceId: 'acme', requestId: 'req-1' };
const NOW = Date.parse('2026-03-05T09:00:00.000Z');
const HOUR_MS = 3_600_000;

function harness(options: { lastPass: Date | null; mode?: ToggleMode }): {
  readonly enqueued: EnqueueRequest[];
  readonly run: () => Promise<Result<string>>;
} {
  const enqueued: EnqueueRequest[] = [];
  const toggles: Pick<ToggleReader, 'mode'> = {
    mode: (key: ToggleKey) => (key === 'dream.enabled' ? (options.mode ?? 'on') : 'on'),
  };
  const lastPass: LastDreamPass = { startedAt: () => Promise.resolve(ok(options.lastPass)) };
  const jobs = {
    enqueue: (_ctx: UseCaseContext, request: EnqueueRequest) => {
      enqueued.push(request);
      return Promise.resolve(
        ok({
          id: 'job-1',
          kind: request.kind,
          status: 'queued' as const,
          dedupeKey: request.dedupeKey,
          attempts: 0,
          maxAttempts: 5,
          runAt: new Date(NOW),
          leaseExpiresAt: null,
          lastError: null,
        }),
      );
    },
  } satisfies Pick<JobService, 'enqueue'>;
  return {
    enqueued,
    run: () =>
      enqueueWakeCatchupIfMissed({ clock: new TestClock(NOW), toggles, lastPass, jobs }, ctx),
  };
}

describe('default schedules', () => {
  it('has no cron entry for the wake catch-up job and one entry per other scheduled kind', () => {
    const kinds = DEFAULT_SCHEDULES.map((entry) => entry.kind);

    expect(kinds).not.toContain('dream.wake_catchup');
    expect(kinds.length).toBe(JOB_KINDS.length - 1);
    expect(new Set(kinds).size).toBe(kinds.length);
  });

  it('runs digest.daily at 07:30 local time, after digest.overnight at 07:00', () => {
    const overnight = DEFAULT_SCHEDULES.find((entry) => entry.kind === 'digest.overnight');
    const daily = DEFAULT_SCHEDULES.find((entry) => entry.kind === 'digest.daily');
    if (overnight === undefined || daily === undefined) {
      throw new Error('digest schedules are missing');
    }
    expect(daily.spec).toEqual({ kind: 'daily', at: '07:30' });

    const after = new Date('2026-03-05T00:00:00.000Z');
    const overnightAt = nextRunAt(overnight.spec, after, 'Europe/Lisbon');
    const dailyAt = nextRunAt(daily.spec, after, 'Europe/Lisbon');
    expect(overnightAt.ok && dailyAt.ok).toBe(true);
    if (overnightAt.ok && dailyAt.ok) {
      expect(dailyAt.value.getTime() - overnightAt.value.getTime()).toBe(30 * 60_000);
    }
  });

  it('moves the sweep time and the intake staleness interval from workspace settings', () => {
    const settings = new StaticSettings({ 'sweep.at': '03:15', 'intake.stalenessMinutes': 45 });

    const schedules = schedulesFromSettings(settings);

    expect(schedules.find((entry) => entry.kind === 'sweep.daily')?.spec).toEqual({
      kind: 'daily',
      at: '03:15',
    });
    expect(schedules.find((entry) => entry.kind === 'intake.staleness')?.spec).toEqual({
      kind: 'interval',
      everyMinutes: 45,
    });
    expect(schedules.find((entry) => entry.kind === 'digest.daily')?.spec).toEqual({
      kind: 'daily',
      at: '07:30',
    });
  });
});

describe('maintenance tasks', () => {
  it('sweeps idle local models every minute and prunes run directories once a day', () => {
    expect(MAINTENANCE_TASKS).toEqual([
      { id: 'local-model.idle-sweep', everyMs: 60_000 },
      { id: 'run-dirs.prune', everyMs: 86_400_000 },
    ]);
  });
});

describe('wake catch-up at start-up', () => {
  it('enqueues one catch-up job after the missed window, keyed by the instant the window ran out', async () => {
    const lastPass = new Date(NOW - (DREAM_MISSED_WINDOW_HOURS + 6) * HOUR_MS);
    const { enqueued, run } = harness({ lastPass });

    const outcome = await run();

    expect(outcome.ok && outcome.value).toBe('enqueued');
    expect(enqueued).toEqual([
      {
        kind: 'dream.wake_catchup',
        payload: {},
        dedupeKey: `dream.wake_catchup:${new Date(lastPass.getTime() + DREAM_MISSED_WINDOW_HOURS * HOUR_MS).toISOString()}`,
      },
    ]);
  });

  it('enqueues nothing while the last pass is inside the window', async () => {
    const { enqueued, run } = harness({ lastPass: new Date(NOW - 3 * HOUR_MS) });

    const outcome = await run();

    expect(outcome.ok && outcome.value).toBe('not_due');
    expect(enqueued).toEqual([]);
  });

  it('enqueues a catch-up when no pass has ever run', async () => {
    const { enqueued, run } = harness({ lastPass: null });

    const outcome = await run();

    expect(outcome.ok && outcome.value).toBe('enqueued');
    expect(enqueued[0]?.dedupeKey).toBe('dream.wake_catchup:2026-03-05T00:00:00.000Z');
  });

  it('enqueues nothing while the dream toggle is off', async () => {
    const { enqueued, run } = harness({ lastPass: null, mode: 'off' });

    const outcome = await run();

    expect(outcome.ok && outcome.value).toBe('toggle_off');
    expect(enqueued).toEqual([]);
  });
});
