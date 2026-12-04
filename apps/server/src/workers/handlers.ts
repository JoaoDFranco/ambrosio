// SPDX-License-Identifier: Apache-2.0
// One toggle-gated handler per background job kind. Each handler delegates to the service that
// owns the work; it never builds a service, touches a repository or changes canonical content.

import type { ToggleReader, UseCaseContext } from '@ambrosio/app-kit';
import type { CapabilityManifest, CapabilityVerifier } from '@ambrosio/app-learning';
import type { IndexStorage } from '@ambrosio/app-knowledge';
import type { JobHandler, JobInvocation } from '@ambrosio/app-platform';
import { DEFAULT_JOB_SCHEDULES, WAKE_TRIGGERED_JOBS } from '@ambrosio/domain-platform';
import { periodFor, type DigestKind } from '@ambrosio/domain-learning';
import { verifyCapabilityManifest } from '@ambrosio/harnesses';
import { appError, err, ok, toIso, type Clock, type Iso8601, type Result } from '@ambrosio/kernel';
import { JOB_KINDS, type JobKind, type ToggleKey } from '@ambrosio/schemas';

/** What a handler tells the service it calls about how the run may act. */
export type HandlerRunOptions = {
  /** True while the toggle is in shadow mode: results are kept out of reviewer-facing lists. */
  readonly hidden: boolean;
  readonly signal?: AbortSignal;
};

export type JobSkipReason = 'toggle_off' | 'shadow_unsupported';

export interface JobSkipRecorder {
  skipped(kind: JobKind, reason: JobSkipReason): void;
}

/** Workspace-scoped lists that the parameterised handlers walk, one service call per entry. */
export interface JobTargets {
  claimSweepRepos(ctx: UseCaseContext): Promise<Result<readonly string[]>>;
  catalogueIds(ctx: UseCaseContext): Promise<Result<readonly string[]>>;
  activeIntakeRunIds(ctx: UseCaseContext): Promise<Result<readonly string[]>>;
  federationMountIds(ctx: UseCaseContext): Promise<Result<readonly string[]>>;
}

export type ModelProfileUpgrade = {
  readonly fromProfile: string;
  readonly toProfile: string;
};

/** Names the model profile change the retirement probe should evaluate, when there is one. */
export interface T3ProfileSource {
  pending(ctx: UseCaseContext): Promise<Result<ModelProfileUpgrade | null>>;
}

export type ShadowReindexTarget = {
  readonly modelProfile: string;
  readonly storage: IndexStorage;
};

type Outcome = Promise<Result<unknown>>;

/**
 * Service surfaces the handlers call. Each method takes the run options last, so a real
 * service whose method has fewer parameters satisfies the interface as it is.
 */
export interface JobHandlerDeps {
  readonly clock: Clock;
  readonly toggles: Pick<ToggleReader, 'mode'>;
  readonly skips: JobSkipRecorder;
  /**
   * Job kinds whose service keeps shadow results hidden when it is told to. A kind outside this
   * set is skipped in shadow mode, because running it could publish results the toggle holds back.
   */
  readonly honorsHidden: ReadonlySet<JobKind>;
  /** IANA zone the digest periods are cut in. */
  readonly timezone: string;
  /** Identity that holds the Dream lease for runs started by the worker. */
  readonly dreamHolder: string;
  readonly targets: JobTargets;
  readonly t3Profiles: T3ProfileSource;
  readonly shadowReindex: ShadowReindexTarget;
  readonly prSync: {
    pollDue(ctx: UseCaseContext, options: HandlerRunOptions): Outcome;
  };
  readonly claims: {
    runSweep(
      ctx: UseCaseContext,
      input: { readonly repo: string; readonly trigger: 'scheduled' },
      options: HandlerRunOptions,
    ): Outcome;
  };
  readonly dream: {
    run(
      ctx: UseCaseContext,
      input: {
        readonly mode: 'local_wake';
        readonly depth: 'full';
        readonly holder: string;
        readonly signal?: AbortSignal;
      },
      options: HandlerRunOptions,
    ): Outcome;
  };
  readonly digests: {
    generate(
      ctx: UseCaseContext,
      input: { readonly kind: DigestKind; readonly period: string },
      options: HandlerRunOptions,
    ): Outcome;
  };
  readonly curation: {
    runWeekly(ctx: UseCaseContext, options: HandlerRunOptions): Outcome;
  };
  readonly improver: {
    runWeekly(ctx: UseCaseContext, options: HandlerRunOptions): Outcome;
  };
  readonly ecosystem: {
    scan(ctx: UseCaseContext, options: HandlerRunOptions): Outcome;
  };
  readonly intake: {
    checkStaleness(
      ctx: UseCaseContext,
      intakeRunId: string,
      input: { readonly trigger: 'timer'; readonly hidden: boolean },
    ): Outcome;
  };
  readonly purge: {
    resumePending(
      ctx: UseCaseContext,
      input: { readonly limit?: number },
      options: HandlerRunOptions,
    ): Outcome;
  };
  readonly contests: {
    replayOwed(
      ctx: UseCaseContext,
      input: { readonly limit?: number },
      options: HandlerRunOptions,
    ): Outcome;
  };
  readonly retention: {
    run(
      ctx: UseCaseContext,
      input: { readonly batch?: number },
      options: HandlerRunOptions,
    ): Outcome;
  };
  readonly catalogues: {
    sync(ctx: UseCaseContext, catalogueId: string, options: HandlerRunOptions): Outcome;
  };
  readonly signalBus: {
    consumeOnce(
      ctx: UseCaseContext,
      input: { readonly signal?: AbortSignal },
      options: HandlerRunOptions,
    ): Outcome;
    processOnce(ctx: UseCaseContext, options: HandlerRunOptions): Outcome;
  };
  readonly ingest: {
    resumePending(
      ctx: UseCaseContext,
      input: { readonly limit?: number },
      options: HandlerRunOptions,
    ): Outcome;
  };
  readonly priorityIngest: {
    drain(
      ctx: UseCaseContext,
      input: { readonly signal?: AbortSignal },
      options: HandlerRunOptions,
    ): Outcome;
    reindex(ctx: UseCaseContext, input: ShadowReindexTarget, options: HandlerRunOptions): Outcome;
  };
  readonly federation: {
    syncMount(ctx: UseCaseContext, brainId: string, options: HandlerRunOptions): Outcome;
  };
  readonly t3Retirement: {
    onModelProfileUpgraded(
      ctx: UseCaseContext,
      input: ModelProfileUpgrade,
      options: HandlerRunOptions,
    ): Outcome;
  };
  readonly calibration: {
    recomputeBands(ctx: UseCaseContext, nowIso: Iso8601, options: HandlerRunOptions): Outcome;
  };
  readonly changesets: {
    gateAndPublish(ctx: UseCaseContext, changesetId: string, options: HandlerRunOptions): Outcome;
    gatePending(
      ctx: UseCaseContext,
      input: { readonly limit: number },
      options: HandlerRunOptions,
    ): Outcome;
    mirrorPending(ctx: UseCaseContext, limit: number, options: HandlerRunOptions): Outcome;
  };
}

/** Changesets the five-minute sweep gates per run: the oldest one, so a lost job is recovered. */
export const GATE_SWEEP_LIMIT = 1;

// Default chosen: a mirror pass writes at most this many changesets so one run stays short and
// the next five-minute pass continues where it stopped.
export const MIRROR_BATCH_LIMIT = 50;

/** Toggle behind each job kind, derived from the schedule entries and the wake-triggered jobs. */
export const JOB_TOGGLES: Readonly<Record<JobKind, ToggleKey | null>> = Object.fromEntries([
  ...DEFAULT_JOB_SCHEDULES.map((entry) => [entry.kind, entry.toggleKey] as const),
  ...WAKE_TRIGGERED_JOBS.map((job) => [job.kind, job.toggleKey] as const),
]) as Record<JobKind, ToggleKey | null>;

/** Binds the improver's capability verifier port to the frozen capability library check. */
export const capabilityVerifier: CapabilityVerifier = {
  verify: (manifest: CapabilityManifest): Result<void> => verifyCapabilityManifest(manifest),
};

type HandlerBody = (job: JobInvocation, ctx: UseCaseContext, options: HandlerRunOptions) => Outcome;

function optionsOf(hidden: boolean, signal: AbortSignal | undefined): HandlerRunOptions {
  return signal === undefined ? { hidden } : { hidden, signal };
}

function gated(deps: JobHandlerDeps, kind: JobKind, body: HandlerBody): JobHandler {
  return async (job, ctx, signal): Promise<Result<void>> => {
    const key = JOB_TOGGLES[kind];
    const mode = key === null ? 'on' : deps.toggles.mode(key);
    if (mode === 'off' || mode === 'trial') {
      deps.skips.skipped(kind, 'toggle_off');
      return ok(undefined);
    }
    if (mode === 'shadow' && !deps.honorsHidden.has(kind)) {
      deps.skips.skipped(kind, 'shadow_unsupported');
      return ok(undefined);
    }
    const outcome = await body(job, ctx, optionsOf(mode === 'shadow', signal));
    return outcome.ok ? ok(undefined) : outcome;
  };
}

/** Calls the service once per entry; one failing entry does not keep the others from running. */
async function forEachEntry(
  options: HandlerRunOptions,
  listed: Result<readonly string[]>,
  run: (entry: string) => Outcome,
): Outcome {
  if (!listed.ok) {
    return listed;
  }
  let firstFailure: Result<unknown> | null = null;
  for (const entry of listed.value) {
    if (options.signal?.aborted === true) {
      break;
    }
    const outcome = await run(entry);
    if (!outcome.ok && firstFailure === null) {
      firstFailure = outcome;
    }
  }
  return firstFailure ?? ok(undefined);
}

function changesetIdOf(payload: unknown): string | null {
  if (typeof payload !== 'object' || payload === null) {
    return null;
  }
  const id = Object.entries(payload as Record<string, unknown>).find(
    ([key]) => key === 'changesetId',
  )?.[1];
  return typeof id === 'string' && id.length > 0 ? id : null;
}

function profileUpgradeOf(payload: unknown): ModelProfileUpgrade | null {
  if (typeof payload !== 'object' || payload === null) {
    return null;
  }
  const field = (name: string): unknown =>
    Object.entries(payload).find(([key]) => key === name)?.[1];
  const fromProfile = field('fromProfile');
  const toProfile = field('toProfile');
  return typeof fromProfile === 'string' && typeof toProfile === 'string'
    ? { fromProfile, toProfile }
    : null;
}

function digestHandler(deps: JobHandlerDeps, kind: DigestKind): HandlerBody {
  return async (_job, ctx, options): Outcome => {
    const period = periodFor(kind, deps.clock.now(), deps.timezone);
    if (!period.ok) {
      return period;
    }
    return deps.digests.generate(ctx, { kind, period: period.value }, options);
  };
}

/** Builds the handler of every job kind; the key set equals the job kind catalogue. */
export function createJobHandlers(deps: JobHandlerDeps): ReadonlyMap<JobKind, JobHandler> {
  const bodies: Readonly<Record<JobKind, HandlerBody>> = {
    'prsync.poll': (_job, ctx, options) => deps.prSync.pollDue(ctx, options),
    'sweep.daily': async (_job, ctx, options) =>
      forEachEntry(options, await deps.targets.claimSweepRepos(ctx), (repo) =>
        deps.claims.runSweep(ctx, { repo, trigger: 'scheduled' }, options),
      ),
    'dream.wake_catchup': (_job, ctx, options) =>
      deps.dream.run(
        ctx,
        {
          mode: 'local_wake',
          depth: 'full',
          holder: deps.dreamHolder,
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        },
        options,
      ),
    'digest.overnight': digestHandler(deps, 'overnight'),
    'digest.daily': digestHandler(deps, 'daily'),
    'digest.weekly': digestHandler(deps, 'weekly'),
    'curation.weekly': (_job, ctx, options) => deps.curation.runWeekly(ctx, options),
    'ecosystem.rescan': (_job, ctx, options) => deps.ecosystem.scan(ctx, options),
    'intake.staleness': async (_job, ctx, options) =>
      forEachEntry(options, await deps.targets.activeIntakeRunIds(ctx), (intakeRunId) =>
        deps.intake.checkStaleness(ctx, intakeRunId, { trigger: 'timer', hidden: options.hidden }),
      ),
    'improver.weekly': (_job, ctx, options) => deps.improver.runWeekly(ctx, options),
    'work.retention': async (_job, ctx, options) => {
      const resumed = await deps.purge.resumePending(ctx, {}, options);
      if (!resumed.ok) {
        return resumed;
      }
      const replayed = await deps.contests.replayOwed(ctx, {}, options);
      if (!replayed.ok) {
        return replayed;
      }
      return deps.retention.run(ctx, {}, options);
    },
    'catalogue.sync': async (_job, ctx, options) =>
      forEachEntry(options, await deps.targets.catalogueIds(ctx), (catalogueId) =>
        deps.catalogues.sync(ctx, catalogueId, options),
      ),
    'signal.consume': async (_job, ctx, options) => {
      const consumed = await deps.signalBus.consumeOnce(
        ctx,
        options.signal === undefined ? {} : { signal: options.signal },
        options,
      );
      if (!consumed.ok) {
        return consumed;
      }
      return deps.signalBus.processOnce(ctx, options);
    },
    'ingest.priority': async (_job, ctx, options) => {
      const resumed = await deps.ingest.resumePending(ctx, {}, options);
      if (!resumed.ok) {
        return resumed;
      }
      return deps.priorityIngest.drain(
        ctx,
        options.signal === undefined ? {} : { signal: options.signal },
        options,
      );
    },
    'reindex.shadow': (_job, ctx, options) =>
      deps.priorityIngest.reindex(ctx, deps.shadowReindex, options),
    'federation.sync': async (_job, ctx, options) =>
      forEachEntry(options, await deps.targets.federationMountIds(ctx), (brainId) =>
        deps.federation.syncMount(ctx, brainId, options),
      ),
    't3.retirement': async (job, ctx, options) => {
      const named = profileUpgradeOf(job.payload);
      const upgrade = named === null ? await deps.t3Profiles.pending(ctx) : ok(named);
      if (!upgrade.ok) {
        return upgrade;
      }
      if (upgrade.value === null) {
        return ok(undefined);
      }
      return deps.t3Retirement.onModelProfileUpgraded(ctx, upgrade.value, options);
    },
    'calibration.recompute': (_job, ctx, options) =>
      deps.calibration.recomputeBands(ctx, toIso(deps.clock.now()), options),
    'changeset.gate': (job, ctx, options) => {
      const changesetId = changesetIdOf(job.payload);
      return changesetId === null
        ? deps.changesets.gatePending(ctx, { limit: GATE_SWEEP_LIMIT }, options)
        : deps.changesets.gateAndPublish(ctx, changesetId, options);
    },
    'changeset.mirror': (_job, ctx, options) =>
      deps.changesets.mirrorPending(ctx, MIRROR_BATCH_LIMIT, options),
  };
  const handlers = new Map<JobKind, JobHandler>();
  for (const kind of JOB_KINDS) {
    handlers.set(kind, gated(deps, kind, bodies[kind]));
  }
  return handlers;
}

/**
 * Runs a job through the handler of its kind. A kind with no handler is reported as
 * `unsupported` instead of being skipped.
 */
export async function dispatchJob(
  handlers: ReadonlyMap<JobKind, JobHandler>,
  kind: string,
  job: JobInvocation,
  ctx: UseCaseContext,
  signal?: AbortSignal,
): Promise<Result<void>> {
  const handler = [...handlers].find(([known]) => known === kind)?.[1];
  if (handler === undefined) {
    return err(appError('unsupported', 'no handler exists for this job kind', { kind }));
  }
  return handler(job, ctx, signal);
}
