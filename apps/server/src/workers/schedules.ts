// SPDX-License-Identifier: Apache-2.0
// Job schedules with workspace overrides, the periodic maintenance tasks, and the catch-up
// pass that starts the consolidation cycle after a missed window.

import type { SettingsReader, ToggleReader, UseCaseContext } from '@ambrosio/app-kit';
import type { JobService } from '@ambrosio/app-platform';
import {
  DEFAULT_JOB_SCHEDULES,
  isWakeJobEnabled,
  type JobScheduleEntry,
} from '@ambrosio/domain-platform';
import { ok, type Clock, type Result } from '@ambrosio/kernel';

/**
 * The default schedule entries. The consolidation wake pass has no entry here: it is enqueued by
 * a manual or wake-timer request and by the start-up catch-up below.
 */
export const DEFAULT_SCHEDULES: readonly JobScheduleEntry[] = DEFAULT_JOB_SCHEDULES;

/** Applies the workspace settings that move a default entry to another time or interval. */
export function schedulesFromSettings(
  settings: Pick<SettingsReader, 'get'>,
): readonly JobScheduleEntry[] {
  return DEFAULT_SCHEDULES.map((entry): JobScheduleEntry => {
    if (entry.kind === 'sweep.daily') {
      return { ...entry, spec: { kind: 'daily', at: settings.get('sweep.at') } };
    }
    if (entry.kind === 'intake.staleness') {
      return {
        ...entry,
        spec: { kind: 'interval', everyMinutes: settings.get('intake.stalenessMinutes') },
      };
    }
    return entry;
  });
}

export const MAINTENANCE_TASK_IDS = ['local-model.idle-sweep', 'run-dirs.prune'] as const;
export type MaintenanceTaskId = (typeof MAINTENANCE_TASK_IDS)[number];

export type MaintenanceTask = {
  readonly id: MaintenanceTaskId;
  readonly everyMs: number;
};

const SECOND_MS = 1_000;
const DAY_MS = 86_400_000;

/** Work the loop runs on a fixed interval instead of through the job queue. */
export const MAINTENANCE_TASKS: readonly MaintenanceTask[] = [
  { id: 'local-model.idle-sweep', everyMs: 60 * SECOND_MS },
  { id: 'run-dirs.prune', everyMs: DAY_MS },
];

// Default chosen: the consolidation cycle is meant to run about once a day, so a last pass older
// than one day means at least one wake-up went by without it.
export const DREAM_MISSED_WINDOW_HOURS = 24;

const HOUR_MS = 3_600_000;

/** When the last consolidation pass started, or null when none has run yet. */
export interface LastDreamPass {
  startedAt(ctx: UseCaseContext): Promise<Result<Date | null>>;
}

export interface WakeCatchupDeps {
  readonly clock: Clock;
  readonly toggles: Pick<ToggleReader, 'mode'>;
  readonly lastPass: LastDreamPass;
  readonly jobs: Pick<JobService, 'enqueue'>;
}

export type WakeCatchupOutcome = 'enqueued' | 'not_due' | 'toggle_off';

function startOfUtcDay(now: Date): Date {
  return new Date(Math.floor(now.getTime() / DAY_MS) * DAY_MS);
}

/**
 * Queues one wake catch-up job when the last pass is older than the missed window. The dedupe
 * key names the instant the window ran out, so restarting the server again does not queue a
 * second job for the same missed window.
 */
export async function enqueueWakeCatchupIfMissed(
  deps: WakeCatchupDeps,
  ctx: UseCaseContext,
): Promise<Result<WakeCatchupOutcome>> {
  const mode = deps.toggles.mode('dream.enabled');
  if (!isWakeJobEnabled('dream.wake_catchup', { 'dream.enabled': mode })) {
    return ok('toggle_off');
  }
  const last = await deps.lastPass.startedAt(ctx);
  if (!last.ok) {
    return last;
  }
  const now = deps.clock.now();
  const slot =
    last.value === null
      ? startOfUtcDay(now)
      : new Date(last.value.getTime() + DREAM_MISSED_WINDOW_HOURS * HOUR_MS);
  if (last.value !== null && slot.getTime() > now.getTime()) {
    return ok('not_due');
  }
  const enqueued = await deps.jobs.enqueue(ctx, {
    kind: 'dream.wake_catchup',
    payload: {},
    dedupeKey: `dream.wake_catchup:${slot.toISOString()}`,
  });
  if (!enqueued.ok) {
    return enqueued;
  }
  return ok('enqueued');
}
