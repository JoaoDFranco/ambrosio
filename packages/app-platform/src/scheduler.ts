// SPDX-License-Identifier: Apache-2.0
// Materialises default job schedules into due enqueue operations.

import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import { type Result, ok } from '@ambrosio/kernel';
import {
  DEFAULT_JOB_SCHEDULES,
  isScheduleEnabled,
  nextRunAt,
  type JobScheduleEntry,
  type ScheduleSpec,
} from '@ambrosio/domain-platform';
import type { JobKind } from '@ambrosio/schemas';

import type { JobService } from './jobs';
import type { JobScheduleRepository } from './ports/jobs';

export interface TickReport {
  readonly enqueued: readonly JobKind[];
  readonly skippedToggle: readonly JobKind[];
  readonly advanced: readonly JobKind[];
}

interface SchedulerServicePorts {
  readonly schedules: JobScheduleRepository;
  readonly jobs: JobService;
  readonly timeZone: string;
}

function resolveSpec(entry: JobScheduleEntry, settings: AppDeps['settings']): ScheduleSpec {
  if (entry.kind === 'sweep.daily') {
    return { kind: 'daily', at: settings.get('sweep.at') };
  }
  if (entry.kind === 'intake.staleness') {
    return {
      kind: 'interval',
      everyMinutes: settings.get('intake.stalenessMinutes'),
    };
  }
  return entry.spec;
}

export class SchedulerService {
  private readonly clock: AppDeps['clock'];
  private readonly settings: AppDeps['settings'];
  private readonly toggles: AppDeps['toggles'];
  private readonly uow: AppDeps['uow'];
  private readonly schedules: JobScheduleRepository;
  private readonly jobs: JobService;
  private readonly timeZone: string;

  constructor(deps: AppDeps, ports: SchedulerServicePorts) {
    this.clock = deps.clock;
    this.settings = deps.settings;
    this.toggles = deps.toggles;
    this.uow = deps.uow;
    this.schedules = ports.schedules;
    this.jobs = ports.jobs;
    this.timeZone = ports.timeZone;
  }

  async ensureDefaults(ctx: UseCaseContext): Promise<Result<void>> {
    void ctx;
    const now = this.clock.now();
    return this.uow.run(async (tx) => {
      for (const entry of DEFAULT_JOB_SCHEDULES) {
        const spec = resolveSpec(entry, this.settings);
        if (entry.spec.kind === 'adaptive') {
          await this.schedules.upsertDefault(tx, {
            kind: entry.kind,
            spec: entry.spec,
            toggleKey: entry.toggleKey,
            timezone: this.timeZone,
            enabled: true,
            nextRunAt: now,
          });
          continue;
        }
        const next = nextRunAt(spec, now, this.timeZone);
        if (!next.ok) {
          return next;
        }
        await this.schedules.upsertDefault(tx, {
          kind: entry.kind,
          spec,
          toggleKey: entry.toggleKey,
          timezone: this.timeZone,
          enabled: true,
          nextRunAt: next.value,
        });
      }
      return ok(undefined);
    });
  }

  async tick(ctx: UseCaseContext): Promise<Result<TickReport>> {
    const now = this.clock.now();
    const enqueued: JobKind[] = [];
    const skippedToggle: JobKind[] = [];
    const advanced: JobKind[] = [];

    const rows = await this.uow.read((tx) => this.schedules.list(tx));
    for (const row of rows) {
      if (!row.enabled) {
        continue;
      }
      const entry = DEFAULT_JOB_SCHEDULES.find((item) => item.kind === row.kind);
      if (entry === undefined) {
        continue;
      }

      if (entry.spec.kind === 'adaptive') {
        const runnable =
          entry.toggleKey === null || isScheduleEnabled(entry, this.toggles.mode(entry.toggleKey));
        if (runnable) {
          const result = await this.jobs.enqueue(ctx, {
            kind: 'prsync.poll',
            payload: {},
            dedupeKey: 'prsync.poll',
          });
          if (result.ok) {
            enqueued.push('prsync.poll');
          }
        }
        continue;
      }

      if (row.nextRunAt === null || row.nextRunAt.getTime() > now.getTime()) {
        continue;
      }

      const spec = resolveSpec(entry, this.settings);
      const scheduledInstant = row.nextRunAt;
      const toggleMode =
        entry.toggleKey === null ? ('on' as const) : this.toggles.mode(entry.toggleKey);
      const runnable = isScheduleEnabled(entry, toggleMode);
      if (runnable) {
        const dedupeKey = `${row.kind}@${scheduledInstant.toISOString()}`;
        const result = await this.jobs.enqueue(ctx, {
          kind: row.kind,
          payload: {},
          dedupeKey,
          runAt: scheduledInstant,
        });
        if (result.ok) {
          enqueued.push(row.kind);
        }
      } else {
        skippedToggle.push(row.kind);
      }

      const next = nextRunAt(spec, now, this.timeZone);
      if (!next.ok) {
        return next;
      }
      await this.uow.run((tx) => this.schedules.advance(tx, row.kind, now, next.value));
      advanced.push(row.kind);
    }

    return ok({ enqueued, skippedToggle, advanced });
  }
}

export type { JobKind };
