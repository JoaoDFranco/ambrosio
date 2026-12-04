// SPDX-License-Identifier: Apache-2.0
import type { AppDeps, ToggleReader, UseCaseContext } from '@ambrosio/app-kit';
import {
  InMemoryUnitOfWork,
  RecordingEventSink,
  StaticSettings,
  StaticToggles,
  newRecordingLogger,
} from '@ambrosio/app-kit/testing';
import type { CapabilityManifest } from '@ambrosio/app-learning';
import type { JobHandler, JobInvocation } from '@ambrosio/app-platform';
import type {
  CalibrationAndHalfLifeService,
  ChangesetService,
  ClaimService,
  ContestService,
  DreamOrchestratorV2,
  IngestService,
  PrivacyPurgeService,
  PriorityIngestAndShadowReindexService,
  T3RetirementRunner,
} from '@ambrosio/app-knowledge';
import { WorkRetentionService, type RetentionStore } from '@ambrosio/app-platform';
import type { EcosystemService, SignalBusService } from '@ambrosio/app-platform';
import type { PrSyncService } from '@ambrosio/app-reviews';
import type { CatalogueService } from '@ambrosio/app-blueprints';
import type { DigestService, ImproverService } from '@ambrosio/app-learning';
import type { FederationSyncAndFlywheelService } from '@ambrosio/app-federation';
import type { IntakeService } from '@ambrosio/app-work';
import { DEFAULT_JOB_SCHEDULES, type RetentionCandidate } from '@ambrosio/domain-platform';
import { FROZEN_CAPABILITY_LIBRARY } from '@ambrosio/harnesses';
import { appError, err, ok, type Result } from '@ambrosio/kernel';
import { JOB_KINDS, type JobKind, type ToggleKey, type ToggleMode } from '@ambrosio/schemas';
import { describe, expect, expectTypeOf, it } from 'vitest';

import { TestClock } from '../http/test-support.js';
import {
  GATE_SWEEP_LIMIT,
  JOB_TOGGLES,
  MIRROR_BATCH_LIMIT,
  capabilityVerifier,
  createJobHandlers,
  dispatchJob,
  type HandlerRunOptions,
  type JobHandlerDeps,
  type JobSkipReason,
} from './handlers.js';

const ctx: UseCaseContext = { actor: 'job.worker', workspaceId: 'acme', requestId: 'req-1' };

type Call = { readonly name: string; readonly args: readonly unknown[] };

type Harness = {
  readonly deps: JobHandlerDeps;
  readonly calls: Call[];
  readonly skipped: { kind: JobKind; reason: JobSkipReason }[];
  readonly failing: Set<string>;
  readonly modes: Map<ToggleKey, ToggleMode>;
};

function buildHarness(): Harness {
  const calls: Call[] = [];
  const skipped: { kind: JobKind; reason: JobSkipReason }[] = [];
  const failing = new Set<string>();
  const modes = new Map<ToggleKey, ToggleMode>();
  const record = (name: string, ...args: unknown[]): Promise<Result<unknown>> => {
    calls.push({ name, args });
    return Promise.resolve(
      failing.has(name) ? err(appError('unavailable', `${name} failed`)) : ok(undefined),
    );
  };
  const toggles: Pick<ToggleReader, 'mode'> = { mode: (key) => modes.get(key) ?? 'on' };
  const deps: JobHandlerDeps = {
    clock: new TestClock(Date.parse('2026-03-02T12:00:00.000Z')),
    toggles,
    skips: { skipped: (kind, reason) => void skipped.push({ kind, reason }) },
    honorsHidden: new Set(JOB_KINDS),
    timezone: 'UTC',
    dreamHolder: 'worker-holder',
    targets: {
      claimSweepRepos: () => Promise.resolve(ok(['repo-a', 'repo-b', 'repo-c'])),
      catalogueIds: () => Promise.resolve(ok(['cat-1'])),
      activeIntakeRunIds: () => Promise.resolve(ok(['intake-1', 'intake-2'])),
      federationMountIds: () => Promise.resolve(ok(['brain-1'])),
    },
    t3Profiles: {
      pending: () => Promise.resolve(ok({ fromProfile: 'from-a', toProfile: 'to-a' })),
    },
    shadowReindex: { modelProfile: 'embedding', storage: 'float32' },
    prSync: { pollDue: (_ctx, options) => record('prSync.pollDue', options) },
    claims: {
      runSweep: (_ctx, input, options) => record(`claims.runSweep:${input.repo}`, input, options),
    },
    dream: { run: (_ctx, input, options) => record('dream.run', input, options) },
    digests: { generate: (_ctx, input, options) => record('digests.generate', input, options) },
    curation: { runWeekly: (_ctx, options) => record('curation.runWeekly', options) },
    improver: { runWeekly: (_ctx, options) => record('improver.runWeekly', options) },
    ecosystem: { scan: (_ctx, options) => record('ecosystem.scan', options) },
    intake: {
      checkStaleness: (_ctx, id, input) => record(`intake.checkStaleness:${id}`, input),
    },
    purge: {
      resumePending: (_ctx, input, options) => record('purge.resumePending', input, options),
    },
    contests: {
      replayOwed: (_ctx, input, options) => record('contests.replayOwed', input, options),
    },
    retention: { run: (_ctx, input, options) => record('retention.run', input, options) },
    catalogues: { sync: (_ctx, id, options) => record(`catalogues.sync:${id}`, options) },
    signalBus: {
      consumeOnce: (_ctx, input, options) => record('signalBus.consumeOnce', input, options),
      processOnce: (_ctx, options) => record('signalBus.processOnce', options),
    },
    ingest: {
      resumePending: (_ctx, input, options) => record('ingest.resumePending', input, options),
    },
    priorityIngest: {
      drain: (_ctx, input, options) => record('priorityIngest.drain', input, options),
      reindex: (_ctx, input, options) => record('priorityIngest.reindex', input, options),
    },
    federation: { syncMount: (_ctx, id, options) => record(`federation.syncMount:${id}`, options) },
    t3Retirement: {
      onModelProfileUpgraded: (_ctx, input, options) =>
        record('t3Retirement.onModelProfileUpgraded', input, options),
    },
    calibration: {
      recomputeBands: (_ctx, nowIso, options) =>
        record('calibration.recomputeBands', nowIso, options),
    },
    changesets: {
      gateAndPublish: (_ctx, id, options) => record('changesets.gateAndPublish', id, options),
      gatePending: (_ctx, input, options) => record('changesets.gatePending', input, options),
      mirrorPending: (_ctx, limit, options) => record('changesets.mirrorPending', limit, options),
    },
  };
  return { deps, calls, skipped, failing, modes };
}

function handlerOf(deps: JobHandlerDeps, kind: JobKind): JobHandler {
  const handler = createJobHandlers(deps).get(kind);
  if (handler === undefined) {
    throw new Error(`no handler for ${kind}`);
  }
  return handler;
}

function jobOf(kind: JobKind, payload: unknown = {}): JobInvocation {
  return {
    id: 'job-1',
    kind,
    status: 'running',
    dedupeKey: null,
    attempts: 1,
    maxAttempts: 5,
    runAt: new Date('2026-03-02T11:00:00.000Z'),
    leaseExpiresAt: null,
    lastError: null,
    payload,
  };
}

function names(calls: readonly Call[]): string[] {
  return calls.map((call) => call.name);
}

describe('createJobHandlers', () => {
  it('builds exactly one handler per job kind and none extra', () => {
    const handlers = createJobHandlers(buildHarness().deps);

    expect([...handlers.keys()].sort()).toEqual([...JOB_KINDS].sort());
    expect(handlers.size).toBe(JOB_KINDS.length);
  });

  it('answers unsupported for a kind with no handler instead of ignoring it', async () => {
    const handlers = createJobHandlers(buildHarness().deps);

    const result = await dispatchJob(handlers, 'dream.nightly', jobOf('prsync.poll'), ctx);

    expect(!result.ok && result.error.code).toBe('unsupported');
  });

  it('dispatches a known kind to its handler', async () => {
    const harness = buildHarness();

    const result = await dispatchJob(
      createJobHandlers(harness.deps),
      'prsync.poll',
      jobOf('prsync.poll'),
      ctx,
    );

    expect(result.ok).toBe(true);
    expect(names(harness.calls)).toEqual(['prSync.pollDue']);
  });
});

describe('JOB_TOGGLES', () => {
  it('takes every toggle from the schedule entries and names the dream toggle for the wake job', () => {
    for (const entry of DEFAULT_JOB_SCHEDULES) {
      expect(JOB_TOGGLES[entry.kind]).toBe(entry.toggleKey);
    }
    expect(JOB_TOGGLES['dream.wake_catchup']).toBe('dream.enabled');
    expect(Object.keys(JOB_TOGGLES).sort()).toEqual([...JOB_KINDS].sort());
  });
});

describe('toggle gating', () => {
  it('skips every gated kind without a service call when its toggle is off and records the skip', async () => {
    const gatedKinds = JOB_KINDS.filter((kind) => JOB_TOGGLES[kind] !== null);
    expect(gatedKinds.length).toBeGreaterThan(0);

    for (const kind of gatedKinds) {
      const harness = buildHarness();
      const key = JOB_TOGGLES[kind];
      if (key === null) {
        continue;
      }
      harness.modes.set(key, 'off');

      const result = await handlerOf(harness.deps, kind)(jobOf(kind), ctx);

      expect(result.ok).toBe(true);
      expect(harness.calls).toEqual([]);
      expect(harness.skipped).toEqual([{ kind, reason: 'toggle_off' }]);
    }
  });

  it('runs kinds without a toggle regardless of toggle modes', async () => {
    const harness = buildHarness();
    harness.modes.set('prsync.enabled', 'off');

    const result = await handlerOf(harness.deps, 'changeset.mirror')(
      jobOf('changeset.mirror'),
      ctx,
    );

    expect(result.ok).toBe(true);
    expect(names(harness.calls)).toEqual(['changesets.mirrorPending']);
    expect(harness.skipped).toEqual([]);
  });

  it('shadow passes the hidden flag and on does not', async () => {
    const shadow = buildHarness();
    shadow.modes.set('prsync.enabled', 'shadow');
    const live = buildHarness();
    live.modes.set('prsync.enabled', 'on');

    await handlerOf(shadow.deps, 'prsync.poll')(jobOf('prsync.poll'), ctx);
    await handlerOf(live.deps, 'prsync.poll')(jobOf('prsync.poll'), ctx);

    expect(shadow.calls[0]?.args[0]).toEqual({ hidden: true });
    expect(live.calls[0]?.args[0]).toEqual({ hidden: false });
  });

  it('skips a shadow run without a service call when the service cannot keep results hidden', async () => {
    const harness = buildHarness();
    harness.modes.set('prsync.enabled', 'shadow');
    const deps: JobHandlerDeps = {
      ...harness.deps,
      honorsHidden: new Set(JOB_KINDS.filter((kind) => kind !== 'prsync.poll')),
    };

    const result = await handlerOf(deps, 'prsync.poll')(jobOf('prsync.poll'), ctx);

    expect(result.ok).toBe(true);
    expect(harness.calls).toEqual([]);
    expect(harness.skipped).toEqual([{ kind: 'prsync.poll', reason: 'shadow_unsupported' }]);

    harness.modes.set('prsync.enabled', 'on');
    await handlerOf(deps, 'prsync.poll')(jobOf('prsync.poll'), ctx);
    expect(names(harness.calls)).toEqual(['prSync.pollDue']);
  });

  it('hands the abort signal to the service through the run options', async () => {
    const harness = buildHarness();
    const controller = new AbortController();

    await handlerOf(harness.deps, 'ecosystem.rescan')(
      jobOf('ecosystem.rescan'),
      ctx,
      controller.signal,
    );

    const options = harness.calls[0]?.args[0] as HandlerRunOptions;
    expect(options.signal).toBe(controller.signal);
  });

  it('returns the service error unchanged', async () => {
    const harness = buildHarness();
    harness.failing.add('improver.runWeekly');

    const result = await handlerOf(harness.deps, 'improver.weekly')(jobOf('improver.weekly'), ctx);

    expect(!result.ok && result.error.code).toBe('unavailable');
  });
});

describe('handler delegation', () => {
  it('starts the Dream wake pass with the worker holder and calls nothing else', async () => {
    const harness = buildHarness();
    const controller = new AbortController();

    const result = await handlerOf(harness.deps, 'dream.wake_catchup')(
      jobOf('dream.wake_catchup'),
      ctx,
      controller.signal,
    );

    expect(result.ok).toBe(true);
    expect(names(harness.calls)).toEqual(['dream.run']);
    expect(harness.calls[0]?.args[0]).toEqual({
      mode: 'local_wake',
      depth: 'full',
      holder: 'worker-holder',
      signal: controller.signal,
    });
  });

  it('skips the Dream wake pass when the dream toggle is off', async () => {
    const harness = buildHarness();
    harness.modes.set('dream.enabled', 'off');

    await handlerOf(harness.deps, 'dream.wake_catchup')(jobOf('dream.wake_catchup'), ctx);

    expect(harness.calls).toEqual([]);
  });

  it('cuts each digest period in the configured zone from the clock', async () => {
    const harness = buildHarness();

    await handlerOf(harness.deps, 'digest.overnight')(jobOf('digest.overnight'), ctx);
    await handlerOf(harness.deps, 'digest.daily')(jobOf('digest.daily'), ctx);
    await handlerOf(harness.deps, 'digest.weekly')(jobOf('digest.weekly'), ctx);

    expect(harness.calls.map((call) => call.args[0])).toEqual([
      { kind: 'overnight', period: '2026-03-02' },
      { kind: 'daily', period: '2026-03-02' },
      { kind: 'weekly', period: '2026-W10' },
    ]);
  });

  it('resumes purges, then replays owed contests, then prunes, and stops at the first failure', async () => {
    const harness = buildHarness();

    await handlerOf(harness.deps, 'work.retention')(jobOf('work.retention'), ctx);

    expect(names(harness.calls)).toEqual([
      'purge.resumePending',
      'contests.replayOwed',
      'retention.run',
    ]);

    const failing = buildHarness();
    failing.failing.add('purge.resumePending');
    const result = await handlerOf(failing.deps, 'work.retention')(jobOf('work.retention'), ctx);

    expect(result.ok).toBe(false);
    expect(names(failing.calls)).toEqual(['purge.resumePending']);
  });

  it('resumes unfinished ingest before draining the priority queue', async () => {
    const harness = buildHarness();

    await handlerOf(harness.deps, 'ingest.priority')(jobOf('ingest.priority'), ctx);

    expect(names(harness.calls)).toEqual(['ingest.resumePending', 'priorityIngest.drain']);
  });

  it('consumes signals before processing them', async () => {
    const harness = buildHarness();

    await handlerOf(harness.deps, 'signal.consume')(jobOf('signal.consume'), ctx);

    expect(names(harness.calls)).toEqual(['signalBus.consumeOnce', 'signalBus.processOnce']);
  });

  it('gates the changeset named in the payload and sweeps for the oldest pending one without a payload', async () => {
    const named = buildHarness();
    const sweep = buildHarness();

    await handlerOf(named.deps, 'changeset.gate')(
      jobOf('changeset.gate', { changesetId: 'cs-7' }),
      ctx,
    );
    await handlerOf(sweep.deps, 'changeset.gate')(jobOf('changeset.gate', {}), ctx);

    expect(named.calls.map((call) => [call.name, call.args[0]])).toEqual([
      ['changesets.gateAndPublish', 'cs-7'],
    ]);
    expect(sweep.calls.map((call) => [call.name, call.args[0]])).toEqual([
      ['changesets.gatePending', { limit: GATE_SWEEP_LIMIT }],
    ]);
  });

  it('mirrors a bounded batch of changesets', async () => {
    const harness = buildHarness();

    await handlerOf(harness.deps, 'changeset.mirror')(jobOf('changeset.mirror'), ctx);

    expect(harness.calls[0]?.args[0]).toBe(MIRROR_BATCH_LIMIT);
  });

  it('runs one sweep per repository and reports the first failure after the others ran', async () => {
    const harness = buildHarness();
    harness.failing.add('claims.runSweep:repo-a');

    const result = await handlerOf(harness.deps, 'sweep.daily')(jobOf('sweep.daily'), ctx);

    expect(names(harness.calls)).toEqual([
      'claims.runSweep:repo-a',
      'claims.runSweep:repo-b',
      'claims.runSweep:repo-c',
    ]);
    expect(!result.ok && result.error.message).toBe('claims.runSweep:repo-a failed');
  });

  it('stops walking targets once the abort signal fires', async () => {
    const harness = buildHarness();
    const controller = new AbortController();
    controller.abort();

    await handlerOf(harness.deps, 'sweep.daily')(jobOf('sweep.daily'), ctx, controller.signal);

    expect(harness.calls).toEqual([]);
  });

  it('checks staleness of every active intake run, syncs every catalogue and every mount', async () => {
    const harness = buildHarness();

    await handlerOf(harness.deps, 'intake.staleness')(jobOf('intake.staleness'), ctx);
    await handlerOf(harness.deps, 'catalogue.sync')(jobOf('catalogue.sync'), ctx);
    await handlerOf(harness.deps, 'federation.sync')(jobOf('federation.sync'), ctx);

    expect(names(harness.calls)).toEqual([
      'intake.checkStaleness:intake-1',
      'intake.checkStaleness:intake-2',
      'catalogues.sync:cat-1',
      'federation.syncMount:brain-1',
    ]);
  });

  it('hands the shadow reindex target to the reindex service', async () => {
    const harness = buildHarness();

    await handlerOf(harness.deps, 'reindex.shadow')(jobOf('reindex.shadow'), ctx);

    expect(harness.calls[0]?.args[0]).toEqual({ modelProfile: 'embedding', storage: 'float32' });
  });

  it('probes the profile change named in the payload, else the pending one, else nothing', async () => {
    const named = buildHarness();
    const pending = buildHarness();
    const none = buildHarness();
    const noneDeps: JobHandlerDeps = {
      ...none.deps,
      t3Profiles: { pending: () => Promise.resolve(ok(null)) },
    };

    await handlerOf(named.deps, 't3.retirement')(
      jobOf('t3.retirement', { fromProfile: 'from-p', toProfile: 'to-p' }),
      ctx,
    );
    await handlerOf(pending.deps, 't3.retirement')(jobOf('t3.retirement'), ctx);
    await handlerOf(noneDeps, 't3.retirement')(jobOf('t3.retirement'), ctx);

    expect(named.calls[0]?.args[0]).toEqual({ fromProfile: 'from-p', toProfile: 'to-p' });
    expect(pending.calls[0]?.args[0]).toEqual({ fromProfile: 'from-a', toProfile: 'to-a' });
    expect(none.calls).toEqual([]);
  });

  it('recomputes calibration bands at the clock time', async () => {
    const harness = buildHarness();

    await handlerOf(harness.deps, 'calibration.recompute')(jobOf('calibration.recompute'), ctx);

    expect(harness.calls[0]?.args[0]).toBe('2026-03-02T12:00:00.000Z');
  });

  it('calls the curation, improver, ecosystem and prsync services once each', async () => {
    const harness = buildHarness();

    for (const kind of [
      'curation.weekly',
      'improver.weekly',
      'ecosystem.rescan',
      'prsync.poll',
    ] as const) {
      await handlerOf(harness.deps, kind)(jobOf(kind), ctx);
    }

    expect(names(harness.calls)).toEqual([
      'curation.runWeekly',
      'improver.runWeekly',
      'ecosystem.scan',
      'prSync.pollDue',
    ]);
  });
});

describe('work.retention with the real retention service', () => {
  it('prunes only uncited run steps and leaves sources, proposals and live contests untouched', async () => {
    const rows: RetentionCandidate[] = [
      { table: 'work.source', id: 'src-1', purgedByPrivacy: false },
      { table: 'work.proposal', id: 'prop-1' },
      { table: 'work.pending_contest', id: 'contest-open', state: 'open' },
      { table: 'work.pending_contest', id: 'contest-rejected', state: 'rejected' },
      {
        table: 'public.run_step',
        id: 'step-cited',
        runId: 'run-1',
        retrospectiveCompletedAt: '2026-01-01T00:00:00.000Z',
        citedByEvidence: true,
        citedByUseLedger: false,
      },
      {
        table: 'public.run_step',
        id: 'step-free',
        runId: 'run-1',
        retrospectiveCompletedAt: '2026-01-01T00:00:00.000Z',
        citedByEvidence: false,
        citedByUseLedger: false,
      },
    ];
    const pruned: string[] = [];
    const store: RetentionStore = {
      candidates: (_tx, input) =>
        Promise.resolve(ok(input.after === null ? rows.slice(0, input.limit) : [])),
      prune: (_tx, decisions) => {
        pruned.push(...decisions.map((decision) => `${decision.table}:${decision.id}`));
        return Promise.resolve(ok(decisions.length));
      },
      record: () => Promise.resolve(ok(undefined)),
    };
    const clock = new TestClock(Date.parse('2026-03-02T12:00:00.000Z'));
    let next = 0;
    const appDeps: AppDeps = {
      clock,
      ids: {
        next: () => {
          next += 1;
          return `id-${next}`;
        },
      },
      uow: new InMemoryUnitOfWork(),
      events: new RecordingEventSink(),
      settings: new StaticSettings(),
      toggles: new StaticToggles(),
      logger: newRecordingLogger(),
    };
    const service = new WorkRetentionService(appDeps, { store });
    const harness = buildHarness();
    const deps: JobHandlerDeps = {
      ...harness.deps,
      retention: { run: (runCtx, input) => service.run(runCtx, input) },
    };

    const result = await handlerOf(deps, 'work.retention')(jobOf('work.retention'), ctx);

    expect(result.ok).toBe(true);
    expect(pruned).not.toContain('work.source:src-1');
    expect(pruned).not.toContain('work.proposal:prop-1');
    expect(pruned).not.toContain('work.pending_contest:contest-open');
    expect(pruned).not.toContain('public.run_step:step-cited');
    expect([...pruned].sort()).toEqual([
      'public.run_step:step-free',
      'work.pending_contest:contest-rejected',
    ]);
  });
});

describe('capabilityVerifier', () => {
  it('accepts a frozen manifest and rejects one whose content changed', () => {
    const frozen = FROZEN_CAPABILITY_LIBRARY[0];
    if (frozen === undefined) {
      throw new Error('the frozen library is empty');
    }
    const valid: CapabilityManifest = frozen;
    const tampered: CapabilityManifest = { ...frozen, stages: [...frozen.stages, 'extra'] };

    expect(capabilityVerifier.verify(valid).ok).toBe(true);
    const verdict = capabilityVerifier.verify(tampered);
    expect(!verdict.ok && verdict.error.code).toBe('invariant_violated');
  });
});

describe('service assignability', () => {
  it('lets each real service satisfy the handler dependency it stands for', () => {
    expectTypeOf<PrSyncService>().toExtend<JobHandlerDeps['prSync']>();
    expectTypeOf<ClaimService>().toExtend<JobHandlerDeps['claims']>();
    expectTypeOf<DreamOrchestratorV2>().toExtend<JobHandlerDeps['dream']>();
    expectTypeOf<DigestService>().toExtend<JobHandlerDeps['digests']>();
    expectTypeOf<ImproverService>().toExtend<JobHandlerDeps['improver']>();
    expectTypeOf<EcosystemService>().toExtend<JobHandlerDeps['ecosystem']>();
    expectTypeOf<PrivacyPurgeService>().toExtend<JobHandlerDeps['purge']>();
    expectTypeOf<ContestService>().toExtend<JobHandlerDeps['contests']>();
    expectTypeOf<WorkRetentionService>().toExtend<JobHandlerDeps['retention']>();
    expectTypeOf<CatalogueService>().toExtend<JobHandlerDeps['catalogues']>();
    expectTypeOf<SignalBusService>().toExtend<JobHandlerDeps['signalBus']>();
    expectTypeOf<IngestService>().toExtend<JobHandlerDeps['ingest']>();
    expectTypeOf<PriorityIngestAndShadowReindexService>().toExtend<
      JobHandlerDeps['priorityIngest']
    >();
    expectTypeOf<FederationSyncAndFlywheelService>().toExtend<JobHandlerDeps['federation']>();
    expectTypeOf<T3RetirementRunner>().toExtend<JobHandlerDeps['t3Retirement']>();
    expectTypeOf<CalibrationAndHalfLifeService>().toExtend<JobHandlerDeps['calibration']>();
    expectTypeOf<ChangesetService>().toExtend<JobHandlerDeps['changesets']>();
    expectTypeOf<IntakeService>().toExtend<JobHandlerDeps['intake']>();
    expect(true).toBe(true);
  });
});
