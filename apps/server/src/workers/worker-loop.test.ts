// SPDX-License-Identifier: Apache-2.0
import type { UseCaseContext } from '@ambrosio/app-kit';
import type { RunNextOptions, SupervisorHooks, WorkspacePoolHandle } from '@ambrosio/app-platform';
import type { Job } from '@ambrosio/domain-platform';
import { ok, type Result } from '@ambrosio/kernel';
import type { JobKind } from '@ambrosio/schemas';
import { describe, expect, it } from 'vitest';

import { TestClock } from '../http/test-support.js';
import {
  RUNS_DISK_WARNING_BYTES,
  WORKER_CONCURRENCY,
  WORKER_POLL_INTERVAL_MS,
  WORKER_SHUTDOWN_TIMEOUT_MS,
  WorkerLoop,
  createWorkerPool,
  type EndedRun,
  type IdleModel,
  type LoopTimers,
  type PruneInput,
  type PruneResult,
  type RunsDiskUsageWarning,
  type TimerHandle,
  type WorkerLoopDeps,
  type WorkerLoopHandle,
} from './worker-loop.js';

const START = Date.parse('2026-03-02T12:00:00.000Z');
const DAY_MS = 86_400_000;

async function flush(): Promise<void> {
  for (let round = 0; round < 8; round += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

class ManualTimers implements LoopTimers {
  private readonly pending = new Map<number, { due: number; callback: () => void }>();
  private nextId = 1;

  private readonly clock: TestClock;

  constructor(clock: TestClock) {
    this.clock = clock;
  }

  setTimeout(callback: () => void, delayMs: number): TimerHandle {
    const id = this.nextId;
    this.nextId += 1;
    this.pending.set(id, { due: this.clock.now().getTime() + delayMs, callback });
    return id as unknown as TimerHandle;
  }

  clearTimeout(handle: TimerHandle): void {
    this.pending.delete(handle as unknown as number);
  }

  get count(): number {
    return this.pending.size;
  }

  async advance(ms: number): Promise<void> {
    const target = this.clock.now().getTime() + ms;
    for (;;) {
      const due = [...this.pending.entries()]
        .filter(([, timer]) => timer.due <= target)
        .sort((a, b) => a[1].due - b[1].due || a[0] - b[0])[0];
      if (due === undefined) {
        break;
      }
      const [id, timer] = due;
      this.pending.delete(id);
      const now = this.clock.now().getTime();
      if (timer.due > now) {
        this.clock.advanceMs(timer.due - now);
      }
      timer.callback();
      await flush();
    }
    const remaining = target - this.clock.now().getTime();
    if (remaining > 0) {
      this.clock.advanceMs(remaining);
    }
    await flush();
  }
}

type Deferred = { readonly promise: Promise<void>; release(): void };

function deferred(): Deferred {
  let release: () => void = () => undefined;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

type QueuedJob = { readonly kind: JobKind; readonly hold: Deferred | null };

type RunNextCall = {
  readonly workerId: string;
  readonly excludeKinds: readonly JobKind[] | undefined;
  readonly signal: AbortSignal | undefined;
  readonly claimed: JobKind | null;
};

function jobOf(kind: JobKind): Job {
  return {
    id: `job-${kind}`,
    kind,
    status: 'running',
    dedupeKey: null,
    attempts: 1,
    maxAttempts: 5,
    runAt: new Date(START),
    leaseExpiresAt: null,
    lastError: null,
  };
}

type Harness = {
  readonly loop: WorkerLoop;
  readonly clock: TestClock;
  readonly timers: ManualTimers;
  readonly queue: QueuedJob[];
  readonly runNextCalls: RunNextCall[];
  readonly started: JobKind[];
  readonly logs: { level: string; message: string }[];
  readonly gates: { scheduler: Deferred | null };
  readonly counters: { schedulerTicks: number; subscriberRuns: number; schedulerFailures: number };
  readonly idle: { models: IdleModel[]; sweeps: Date[]; unloaded: string[]; fail: boolean };
  readonly prune: {
    runs: EndedRun[];
    active: Set<string>;
    inputs: PruneInput[];
    result: PruneResult;
    warnings: RunsDiskUsageWarning[];
  };
};

function buildHarness(
  options: Partial<Pick<WorkerLoopDeps, 'concurrency' | 'shutdownTimeoutMs'>> = {},
): Harness {
  const clock = new TestClock(START);
  const timers = new ManualTimers(clock);
  const queue: QueuedJob[] = [];
  const runNextCalls: RunNextCall[] = [];
  const started: JobKind[] = [];
  const logs: Harness['logs'] = [];
  const gates: Harness['gates'] = { scheduler: null };
  const counters: Harness['counters'] = {
    schedulerTicks: 0,
    subscriberRuns: 0,
    schedulerFailures: 0,
  };
  const idle: Harness['idle'] = { models: [], sweeps: [], unloaded: [], fail: false };
  const prune: Harness['prune'] = {
    runs: [],
    active: new Set(),
    inputs: [],
    result: { removed: 0, bytesFreed: 0, totalBytes: 0 },
    warnings: [],
  };
  let ids = 0;
  const deps: WorkerLoopDeps = {
    workerId: 'worker-1',
    workspaceId: 'acme',
    clock,
    timers,
    ids: { next: () => `id-${(ids += 1)}` },
    logger: {
      error: (message) => void logs.push({ level: 'error', message }),
      warn: (message) => void logs.push({ level: 'warn', message }),
    },
    scheduler: {
      tick: async () => {
        counters.schedulerTicks += 1;
        if (counters.schedulerFailures > 0) {
          counters.schedulerFailures -= 1;
          throw new Error('scheduler exploded');
        }
        await gates.scheduler?.promise;
        return ok({ enqueued: [], skippedToggle: [], advanced: [] });
      },
    },
    jobs: {
      runNext: async (workerId: string, runOptions?: RunNextOptions) => {
        const excluded = new Set<string>(runOptions?.excludeKinds ?? []);
        const index = queue.findIndex((job) => !excluded.has(job.kind));
        const picked = index < 0 ? undefined : queue.splice(index, 1)[0];
        runNextCalls.push({
          workerId,
          excludeKinds: runOptions?.excludeKinds,
          signal: runOptions?.signal,
          claimed: picked?.kind ?? null,
        });
        if (picked === undefined) {
          return ok(null);
        }
        started.push(picked.kind);
        runOptions?.onClaimed?.(jobOf(picked.kind));
        await picked.hold?.promise;
        return ok({ job: jobOf(picked.kind), terminalStatus: 'succeeded' as const });
      },
    },
    subscribers: {
      runOnce: () => {
        counters.subscriberRuns += 1;
        return Promise.resolve([]);
      },
    },
    maintenance: {
      idle: {
        monitor: {
          sweepIdle: (now: Date) => {
            if (idle.fail) {
              throw new Error('monitor unavailable');
            }
            idle.sweeps.push(now);
            return idle.models;
          },
        },
        unloaderFor: (runtime: string) => ({
          unload: (modelId: string) => {
            idle.unloaded.push(`${runtime}:${modelId}`);
            return Promise.resolve(ok(undefined));
          },
        }),
      },
      prune: {
        runs: {
          list: () => Promise.resolve(ok(prune.runs)),
        },
        activeRunDirs: () => prune.active,
        pruneRunDirectories: (input: PruneInput) => {
          prune.inputs.push(input);
          return Promise.resolve(ok(prune.result));
        },
        runsRoot: '/runs',
        retentionDays: 14,
        warnings: {
          append: (_ctx: UseCaseContext, warning: RunsDiskUsageWarning) => {
            prune.warnings.push(warning);
            return Promise.resolve(ok(undefined));
          },
        },
      },
    },
    ...options,
  };
  return {
    loop: new WorkerLoop(deps),
    clock,
    timers,
    queue,
    runNextCalls,
    started,
    logs,
    gates,
    counters,
    idle,
    prune,
  };
}

describe('WorkerLoop constants', () => {
  it('polls every second, runs two jobs at once and waits ten seconds on shutdown', () => {
    expect(WORKER_POLL_INTERVAL_MS).toBe(1_000);
    expect(WORKER_CONCURRENCY).toBe(2);
    expect(WORKER_SHUTDOWN_TIMEOUT_MS).toBe(10_000);
  });
});

describe('WorkerLoop ticks', () => {
  it('never overlaps ticks: a second request joins the running tick and the timer waits for it', async () => {
    const harness = buildHarness();
    harness.gates.scheduler = deferred();

    harness.loop.start();
    await harness.timers.advance(0);
    const joined = harness.loop.tick();
    await harness.timers.advance(5_000);

    expect(harness.counters.schedulerTicks).toBe(1);

    harness.gates.scheduler.release();
    await joined;
    harness.gates.scheduler = null;
    await harness.timers.advance(WORKER_POLL_INTERVAL_MS);

    expect(harness.counters.schedulerTicks).toBe(2);
    await harness.loop.stop();
  });

  it('logs a tick error and runs the next tick', async () => {
    const harness = buildHarness();
    harness.counters.schedulerFailures = 1;

    harness.loop.start();
    await harness.timers.advance(0);
    await harness.timers.advance(WORKER_POLL_INTERVAL_MS);

    expect(harness.logs.some((entry) => entry.level === 'error')).toBe(true);
    expect(harness.counters.schedulerTicks).toBe(2);
    expect(harness.counters.subscriberRuns).toBe(1);
    await harness.loop.stop();
  });

  it('runs the subscribers after claiming jobs in every tick', async () => {
    const harness = buildHarness();

    await harness.loop.tick();

    expect(harness.counters.subscriberRuns).toBe(1);
  });
});

describe('WorkerLoop concurrency', () => {
  it('keeps at most two jobs running and claims again once a slot frees', async () => {
    const harness = buildHarness();
    const holds = [deferred(), deferred(), deferred(), deferred(), deferred()];
    for (const hold of holds) {
      harness.queue.push({ kind: 'prsync.poll', hold });
    }

    await harness.loop.tick();
    await harness.loop.tick();

    expect(harness.started).toHaveLength(2);
    expect(harness.runNextCalls).toHaveLength(2);

    holds[0]?.release();
    await flush();
    await harness.loop.tick();

    expect(harness.started).toHaveLength(3);
    for (const hold of holds) {
      hold.release();
    }
    await harness.loop.stop();
  });

  it('passes the worker id and the abort signal to every claim', async () => {
    const harness = buildHarness();
    harness.queue.push({ kind: 'sweep.daily', hold: null });

    await harness.loop.tick();

    expect(harness.runNextCalls[0]?.workerId).toBe('worker-1');
    expect(harness.runNextCalls[0]?.signal?.aborted).toBe(false);
  });

  it('excludes gate jobs while one runs, so one tick runs one gate job and the Dream job', async () => {
    const harness = buildHarness();
    const gateHold = deferred();
    harness.queue.push(
      { kind: 'changeset.gate', hold: gateHold },
      { kind: 'changeset.gate', hold: null },
      { kind: 'dream.wake_catchup', hold: null },
    );

    await harness.loop.tick();

    expect(harness.started).toEqual(['changeset.gate', 'dream.wake_catchup']);
    expect(harness.runNextCalls[0]?.excludeKinds).toBeUndefined();
    expect(harness.runNextCalls[1]?.excludeKinds).toEqual(['changeset.gate']);
    expect(harness.queue.map((job) => job.kind)).toEqual(['changeset.gate']);

    gateHold.release();
    await flush();
    await harness.loop.tick();

    expect(harness.runNextCalls[2]?.excludeKinds).toBeUndefined();
    expect(harness.runNextCalls[2]?.claimed).toBe('changeset.gate');
    await harness.loop.stop();
  });
});

describe('WorkerLoop shutdown', () => {
  it('stops claiming, waits up to the timeout, then aborts the running job', async () => {
    const harness = buildHarness();
    const hold = deferred();
    harness.queue.push({ kind: 'sweep.daily', hold });
    await harness.loop.tick();
    const signal = harness.runNextCalls[0]?.signal;

    let stopped = false;
    const stopping = harness.loop.stop().then(() => {
      stopped = true;
    });
    await harness.timers.advance(WORKER_SHUTDOWN_TIMEOUT_MS - 1);

    expect(signal?.aborted).toBe(false);
    expect(stopped).toBe(false);

    await harness.timers.advance(1);

    expect(signal?.aborted).toBe(true);

    hold.release();
    await stopping;
    expect(stopped).toBe(true);

    const callsBefore = harness.runNextCalls.length;
    harness.queue.push({ kind: 'sweep.daily', hold: null });
    await harness.loop.tick();

    expect(harness.runNextCalls).toHaveLength(callsBefore);
  });

  it('finishes without aborting when running work ends inside the timeout', async () => {
    const harness = buildHarness();
    const hold = deferred();
    harness.queue.push({ kind: 'sweep.daily', hold });
    await harness.loop.tick();
    const signal = harness.runNextCalls[0]?.signal;

    const stopping = harness.loop.stop();
    hold.release();
    await stopping;

    expect(signal?.aborted).toBe(false);
  });

  it('resolves a second stop and does not start after stopping', async () => {
    const harness = buildHarness();
    harness.loop.start();
    await harness.timers.advance(0);

    const first = harness.loop.stop();
    const second = harness.loop.stop();
    await first;
    await second;
    harness.loop.start();

    expect(second).toBe(first);
    expect(harness.timers.count).toBe(0);
  });
});

describe('WorkerLoop maintenance', () => {
  it('sweeps idle local models every 60 seconds and unloads each returned model', async () => {
    const harness = buildHarness();
    harness.idle.models = [{ runtime: 'ollama', modelId: 'small-model' }];

    await harness.loop.tick();
    harness.clock.advanceMs(30_000);
    await harness.loop.tick();
    harness.clock.advanceMs(30_000);
    await harness.loop.tick();

    expect(harness.idle.sweeps.map((at) => at.getTime())).toEqual([START, START + 60_000]);
    expect(harness.idle.unloaded).toEqual(['ollama:small-model', 'ollama:small-model']);
  });

  it('prunes run directories once a day and passes only runs past the retention window', async () => {
    const harness = buildHarness();
    harness.prune.active = new Set(['/runs/active']);
    const old = new Date(START - 20 * DAY_MS).toISOString();
    const recent = new Date(START - 2 * DAY_MS).toISOString();
    harness.prune.runs = [
      { runDir: '/runs/old', updatedAt: old },
      { runDir: '/runs/recent', updatedAt: recent },
      { runDir: null, updatedAt: old },
    ];

    await harness.loop.tick();
    harness.clock.advanceMs(DAY_MS - 1);
    await harness.loop.tick();
    harness.clock.advanceMs(1);
    await harness.loop.tick();

    expect(harness.prune.inputs).toHaveLength(2);
    expect(harness.prune.inputs[0]).toEqual({
      runsRoot: '/runs',
      endedRuns: [{ runDir: '/runs/old', endedAt: old }],
      activeRunDirs: new Set(['/runs/active']),
      now: new Date(START).toISOString(),
    });
  });

  it('appends a runs_disk_usage warning above 5 GiB and nothing at or below it', async () => {
    const above = buildHarness();
    above.prune.result = { removed: 1, bytesFreed: 10, totalBytes: RUNS_DISK_WARNING_BYTES + 1 };
    const at = buildHarness();
    at.prune.result = { removed: 0, bytesFreed: 0, totalBytes: RUNS_DISK_WARNING_BYTES };

    await above.loop.tick();
    await at.loop.tick();

    expect(above.prune.warnings).toEqual([
      {
        kind: 'runs_disk_usage',
        totalBytes: RUNS_DISK_WARNING_BYTES + 1,
        thresholdBytes: RUNS_DISK_WARNING_BYTES,
      },
    ]);
    expect(at.prune.warnings).toEqual([]);
    expect(RUNS_DISK_WARNING_BYTES).toBe(5 * 1024 ** 3);
  });

  it('logs a failing maintenance task and still runs the next one', async () => {
    const harness = buildHarness();
    harness.idle.fail = true;
    harness.prune.result = { removed: 0, bytesFreed: 0, totalBytes: 1 };

    await harness.loop.tick();

    expect(harness.logs.filter((entry) => entry.level === 'error')).toHaveLength(1);
    expect(harness.prune.inputs).toHaveLength(1);
  });
});

type FakeLoop = WorkerLoopHandle & { readonly slug: string; readonly trace: string[] };

describe('createWorkerPool', () => {
  function build(): {
    hooks: () => SupervisorHooks;
    loops: FakeLoop[];
    trace: string[];
    pool: ReturnType<typeof createWorkerPool>;
  } {
    let captured: SupervisorHooks = {};
    const loops: FakeLoop[] = [];
    const trace: string[] = [];
    const pool = createWorkerPool(
      { hooks: (hooks) => void (captured = hooks) },
      (handle) => {
        const loop: FakeLoop = {
          slug: handle.slug,
          trace,
          start: () => void trace.push(`start:${handle.slug}`),
          stop: () => {
            trace.push(`stop:${handle.slug}`);
            return Promise.resolve();
          },
        };
        loops.push(loop);
        return loop;
      },
      { error: (message) => void trace.push(`error:${message}`) },
    );
    return { hooks: () => captured, loops, trace, pool };
  }

  const handleOf = (slug: string): WorkspacePoolHandle => ({
    slug,
    close: (): Promise<Result<void>> => Promise.resolve(ok(undefined)),
  });

  it('starts one loop per activated workspace, each built from its own handle', async () => {
    const { hooks, loops, trace, pool } = build();

    await hooks().onActivated?.(handleOf('acme'));
    await hooks().onActivated?.(handleOf('beta'));
    await hooks().onActivated?.(handleOf('acme'));

    expect(loops.map((loop) => loop.slug)).toEqual(['acme', 'beta']);
    expect(trace).toEqual(['start:acme', 'start:beta']);
    expect(pool.loopFor('acme')).toBe(loops[0]);
  });

  it('stops the workspace loop before hibernation and starts a fresh one on wake', async () => {
    const { hooks, loops, trace, pool } = build();
    await hooks().onActivated?.(handleOf('acme'));

    await hooks().onBeforeHibernate?.(handleOf('acme'));

    expect(trace).toEqual(['start:acme', 'stop:acme']);
    expect(pool.loopFor('acme')).toBeUndefined();

    await hooks().onActivated?.(handleOf('acme'));

    expect(loops).toHaveLength(2);
    expect(trace.at(-1)).toBe('start:acme');
  });

  it('stops every loop on shutdown', async () => {
    const { hooks, trace, pool } = build();
    await hooks().onActivated?.(handleOf('acme'));
    await hooks().onActivated?.(handleOf('beta'));

    await pool.stopAll();

    expect(trace.filter((entry) => entry.startsWith('stop:')).sort()).toEqual([
      'stop:acme',
      'stop:beta',
    ]);
  });

  it('logs and carries on when a loop cannot be built', async () => {
    let captured: SupervisorHooks = {};
    const errors: string[] = [];
    createWorkerPool(
      { hooks: (hooks) => void (captured = hooks) },
      () => {
        throw new Error('no services');
      },
      { error: (message) => void errors.push(message) },
    );

    await captured.onActivated?.(handleOf('acme'));

    expect(errors).toEqual(['worker loop could not start']);
  });
});
