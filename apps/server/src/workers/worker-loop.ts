// SPDX-License-Identifier: Apache-2.0
// The background loop of one workspace: it materialises due schedules, claims queued jobs up to a
// concurrency cap, runs the event subscribers and the interval maintenance tasks, and shuts down
// gracefully. A loop only ever holds the services of its own workspace.

import type { Logger, UseCaseContext } from '@ambrosio/app-kit';
import type {
  JobService,
  SchedulerService,
  SupervisorHooks,
  WorkspacePoolHandle,
} from '@ambrosio/app-platform';
import type { Clock, IdGenerator, Iso8601, Result } from '@ambrosio/kernel';
import { toIso } from '@ambrosio/kernel';
import type { JobKind } from '@ambrosio/schemas';

import { MAINTENANCE_TASKS, type MaintenanceTaskId } from './schedules.js';
import type { SubscriberRunOutcome } from './subscribers.js';

// Default chosen: one second keeps queued work responsive while an idle workspace costs a single
// cheap claim query per second.
export const WORKER_POLL_INTERVAL_MS = 1_000;

// Default chosen: two concurrent jobs let a slow job run beside the rest of the queue without
// competing for the small pools a localhost install has.
export const WORKER_CONCURRENCY = 2;

// Default chosen: ten seconds is long enough for short jobs to finish on shutdown and short enough
// that closing the app never feels stuck.
export const WORKER_SHUTDOWN_TIMEOUT_MS = 10_000;

// Default chosen: after the abort signal fires, jobs get two more seconds to unwind before the
// pool is released.
export const WORKER_ABORT_GRACE_MS = 2_000;

// Default chosen: runs older than the retention window may hold gigabytes of worktrees, so the
// daily prune warns the digest once the runs directory passes five GiB.
export const RUNS_DISK_WARNING_BYTES = 5 * 1024 * 1024 * 1024;

const GATE_KIND: JobKind = 'changeset.gate';

export type TimerHandle = ReturnType<typeof setTimeout>;

export interface LoopTimers {
  setTimeout(callback: () => void, delayMs: number): TimerHandle;
  clearTimeout(handle: TimerHandle): void;
}

export const systemTimers: LoopTimers = {
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimeout: (handle) => clearTimeout(handle),
};

export type IdleModel = { readonly runtime: string; readonly modelId: string };

export interface ModelUnloader {
  unload(modelId: string): Promise<Result<unknown>>;
}

export type EndedRun = { readonly runDir: string | null; readonly updatedAt: Iso8601 };

export type TerminalRunStatus = 'succeeded' | 'failed' | 'cancelled';

export type PruneInput = {
  readonly runsRoot: string;
  readonly endedRuns: readonly { readonly runDir: string; readonly endedAt: Iso8601 }[];
  readonly activeRunDirs: ReadonlySet<string>;
  readonly now: Iso8601;
};

export type PruneResult = {
  readonly removed: number;
  readonly bytesFreed: number;
  readonly totalBytes: number;
};

export type RunsDiskUsageWarning = {
  readonly kind: 'runs_disk_usage';
  readonly totalBytes: number;
  readonly thresholdBytes: number;
};

/** Receives warnings that belong in the next digest. */
export interface DigestWarningSink {
  append(ctx: UseCaseContext, warning: RunsDiskUsageWarning): Promise<Result<unknown>>;
}

/** The services behind the two interval tasks; the container passes them in. */
export interface MaintenanceDeps {
  readonly idle: {
    readonly monitor: { sweepIdle(now: Date): readonly IdleModel[] };
    unloaderFor(runtime: string): ModelUnloader | null;
  };
  readonly prune: {
    readonly runs: {
      list(
        ctx: UseCaseContext,
        filter: { readonly statuses: readonly TerminalRunStatus[] },
      ): Promise<Result<readonly EndedRun[]>>;
    };
    activeRunDirs(): ReadonlySet<string>;
    pruneRunDirectories(input: PruneInput): Promise<Result<PruneResult>>;
    readonly runsRoot: string;
    readonly retentionDays: number;
    readonly warnings: DigestWarningSink;
  };
}

export interface WorkerLoopDeps {
  readonly workerId: string;
  readonly workspaceId: string;
  readonly clock: Clock;
  readonly timers: LoopTimers;
  readonly ids: Pick<IdGenerator, 'next'>;
  readonly logger: Pick<Logger, 'error' | 'warn'>;
  readonly scheduler: Pick<SchedulerService, 'tick'>;
  readonly jobs: Pick<JobService, 'runNext'>;
  readonly subscribers: { runOnce(): Promise<readonly SubscriberRunOutcome[]> };
  readonly maintenance: MaintenanceDeps;
  readonly pollIntervalMs?: number;
  readonly concurrency?: number;
  readonly shutdownTimeoutMs?: number;
}

const DAY_MS = 86_400_000;

const TERMINAL_RUN_STATUSES: readonly TerminalRunStatus[] = ['succeeded', 'failed', 'cancelled'];

export class WorkerLoop {
  private readonly deps: WorkerLoopDeps;
  private readonly pollIntervalMs: number;
  private readonly concurrency: number;
  private readonly shutdownTimeoutMs: number;
  private readonly abort = new AbortController();
  private readonly active = new Set<Promise<void>>();
  private readonly lastMaintenance = new Map<MaintenanceTaskId, number>();
  private gateRunning = 0;
  private started = false;
  private stopping = false;
  private timer: TimerHandle | null = null;
  private inFlightTick: Promise<void> | null = null;
  private stopPromise: Promise<void> | null = null;

  constructor(deps: WorkerLoopDeps) {
    this.deps = deps;
    this.pollIntervalMs = deps.pollIntervalMs ?? WORKER_POLL_INTERVAL_MS;
    this.concurrency = deps.concurrency ?? WORKER_CONCURRENCY;
    this.shutdownTimeoutMs = deps.shutdownTimeoutMs ?? WORKER_SHUTDOWN_TIMEOUT_MS;
  }

  start(): void {
    if (this.started || this.stopping) {
      return;
    }
    this.started = true;
    this.scheduleNext(0);
  }

  /** Stops claiming, waits for running work up to the timeout, then aborts what is left. */
  stop(): Promise<void> {
    if (this.stopPromise === null) {
      this.stopPromise = this.shutDown();
    }
    return this.stopPromise;
  }

  /** Runs one tick unless one is already running, in which case it joins that one. */
  tick(): Promise<void> {
    if (this.inFlightTick !== null) {
      return this.inFlightTick;
    }
    const run = this.runTick().finally(() => {
      this.inFlightTick = null;
    });
    this.inFlightTick = run;
    return run;
  }

  private scheduleNext(delayMs: number): void {
    if (this.stopping) {
      return;
    }
    this.timer = this.deps.timers.setTimeout(() => {
      this.timer = null;
      void this.tick().then(() => this.scheduleNext(this.pollIntervalMs));
    }, delayMs);
  }

  private contextFor(actor: string): UseCaseContext {
    return { actor, workspaceId: this.deps.workspaceId, requestId: this.deps.ids.next() };
  }

  private async runTick(): Promise<void> {
    if (this.stopping) {
      return;
    }
    try {
      const scheduled = await this.deps.scheduler.tick(this.contextFor('job.scheduler'));
      if (!scheduled.ok) {
        this.deps.logger.warn('schedule tick failed', { code: scheduled.error.code });
      }
      await this.fillSlots();
      if (this.stopping) {
        return;
      }
      await this.deps.subscribers.runOnce();
      await this.runMaintenance();
    } catch (cause) {
      this.deps.logger.error('worker tick failed', {
        workspaceId: this.deps.workspaceId,
        message: cause instanceof Error ? cause.message : 'unknown failure',
      });
    }
  }

  private async fillSlots(): Promise<void> {
    while (!this.stopping && this.active.size < this.concurrency) {
      const claimed = await this.launch();
      if (!claimed) {
        return;
      }
    }
  }

  /**
   * Starts one claim-and-run cycle without waiting for the job to finish and resolves once the
   * claim is settled, so the next slot sees whether a gate job is already running.
   */
  private launch(): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      let claimedKind: string | null = null;
      const excludeKinds: readonly JobKind[] = this.gateRunning > 0 ? [GATE_KIND] : [];
      const slot: Promise<void> = this.deps.jobs
        .runNext(this.deps.workerId, {
          workspaceId: this.deps.workspaceId,
          ...(excludeKinds.length === 0 ? {} : { excludeKinds }),
          signal: this.abort.signal,
          onClaimed: (job) => {
            claimedKind = job.kind;
            if (job.kind === GATE_KIND) {
              this.gateRunning += 1;
            }
            resolve(true);
          },
        })
        .then(
          (outcome) => {
            if (!outcome.ok) {
              this.deps.logger.warn('job run failed', { code: outcome.error.code });
            }
          },
          (cause: unknown) => {
            this.deps.logger.error('job run threw', {
              message: cause instanceof Error ? cause.message : 'unknown failure',
            });
          },
        )
        .finally(() => {
          if (claimedKind === GATE_KIND) {
            this.gateRunning -= 1;
          }
          this.active.delete(slot);
          resolve(false);
        });
      this.active.add(slot);
    });
  }

  private async runMaintenance(): Promise<void> {
    const nowMs = this.deps.clock.now().getTime();
    for (const task of MAINTENANCE_TASKS) {
      if (this.stopping) {
        return;
      }
      const last = this.lastMaintenance.get(task.id);
      if (last !== undefined && nowMs - last < task.everyMs) {
        continue;
      }
      this.lastMaintenance.set(task.id, nowMs);
      try {
        await this.runTask(task.id);
      } catch (cause) {
        this.deps.logger.error('maintenance task failed', {
          task: task.id,
          message: cause instanceof Error ? cause.message : 'unknown failure',
        });
      }
    }
  }

  private async runTask(id: MaintenanceTaskId): Promise<void> {
    switch (id) {
      case 'local-model.idle-sweep':
        return this.sweepIdleModels();
      case 'run-dirs.prune':
        return this.pruneRunDirectories();
    }
  }

  private async sweepIdleModels(): Promise<void> {
    const { idle } = this.deps.maintenance;
    for (const model of idle.monitor.sweepIdle(this.deps.clock.now())) {
      const unloader = idle.unloaderFor(model.runtime);
      if (unloader === null) {
        this.deps.logger.warn('no adapter for an idle local model', { runtime: model.runtime });
        continue;
      }
      const unloaded = await unloader.unload(model.modelId);
      if (!unloaded.ok) {
        this.deps.logger.warn('idle local model did not unload', {
          runtime: model.runtime,
          code: unloaded.error.code,
        });
      }
    }
  }

  private async pruneRunDirectories(): Promise<void> {
    const { prune } = this.deps.maintenance;
    const ctx = this.contextFor('job.maintenance');
    const now = this.deps.clock.now();
    const listed = await prune.runs.list(ctx, { statuses: TERMINAL_RUN_STATUSES });
    if (!listed.ok) {
      this.deps.logger.warn('ended runs could not be listed', { code: listed.error.code });
      return;
    }
    const cutoff = now.getTime() - prune.retentionDays * DAY_MS;
    const endedRuns = listed.value.flatMap((run) =>
      run.runDir !== null && Date.parse(run.updatedAt) < cutoff
        ? [{ runDir: run.runDir, endedAt: run.updatedAt }]
        : [],
    );
    const pruned = await prune.pruneRunDirectories({
      runsRoot: prune.runsRoot,
      endedRuns,
      activeRunDirs: prune.activeRunDirs(),
      now: toIso(now),
    });
    if (!pruned.ok) {
      this.deps.logger.warn('run directories could not be pruned', { code: pruned.error.code });
      return;
    }
    if (pruned.value.totalBytes > RUNS_DISK_WARNING_BYTES) {
      const appended = await prune.warnings.append(ctx, {
        kind: 'runs_disk_usage',
        totalBytes: pruned.value.totalBytes,
        thresholdBytes: RUNS_DISK_WARNING_BYTES,
      });
      if (!appended.ok) {
        this.deps.logger.warn('disk usage warning was not recorded', { code: appended.error.code });
      }
    }
  }

  private async shutDown(): Promise<void> {
    this.stopping = true;
    if (this.timer !== null) {
      this.deps.timers.clearTimeout(this.timer);
      this.timer = null;
    }
    const settled = Promise.allSettled([
      ...(this.inFlightTick === null ? [] : [this.inFlightTick]),
      ...this.active,
    ]).then(() => undefined);
    if (await this.settlesWithin(settled, this.shutdownTimeoutMs)) {
      return;
    }
    this.abort.abort();
    await this.settlesWithin(settled, WORKER_ABORT_GRACE_MS);
  }

  private settlesWithin(settled: Promise<void>, delayMs: number): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      const handle = this.deps.timers.setTimeout(() => resolve(false), delayMs);
      void settled.then(() => {
        this.deps.timers.clearTimeout(handle);
        resolve(true);
      });
    });
  }
}

export interface WorkerLoopHandle {
  start(): void;
  stop(): Promise<void>;
}

/** Builds the loop for one workspace from that workspace's own pool handle. */
export type WorkerLoopFactory = (handle: WorkspacePoolHandle) => WorkerLoopHandle;

export interface WorkerPool {
  /** The loop running for the workspace, if its pool is active. */
  loopFor(slug: string): WorkerLoopHandle | undefined;
  stopAll(): Promise<void>;
}

/**
 * Starts a loop when a workspace pool is acquired or woken and stops it before the pool
 * hibernates. Each loop is built from its own pool handle, so it never sees another workspace.
 */
export function createWorkerPool(
  supervisor: { hooks(hooks: SupervisorHooks): void },
  factory: WorkerLoopFactory,
  logger: Pick<Logger, 'error'>,
): WorkerPool {
  const loops = new Map<string, WorkerLoopHandle>();
  supervisor.hooks({
    onActivated: (handle) => {
      if (loops.has(handle.slug)) {
        return Promise.resolve();
      }
      try {
        const loop = factory(handle);
        loops.set(handle.slug, loop);
        loop.start();
      } catch (cause) {
        loops.delete(handle.slug);
        logger.error('worker loop could not start', {
          slug: handle.slug,
          message: cause instanceof Error ? cause.message : 'unknown failure',
        });
      }
      return Promise.resolve();
    },
    onBeforeHibernate: async (handle) => {
      const loop = loops.get(handle.slug);
      loops.delete(handle.slug);
      await loop?.stop();
    },
  });
  return {
    loopFor: (slug) => loops.get(slug),
    stopAll: async () => {
      const running = [...loops.values()];
      loops.clear();
      await Promise.all(running.map((loop) => loop.stop()));
    },
  };
}
