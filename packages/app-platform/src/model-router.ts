// SPDX-License-Identifier: Apache-2.0
// Background model routing: profiles, cache, budgets and Cursor fallback.

import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import {
  checkBudget,
  emptyBudgetLedger,
  parseClassificationOrRestricted,
  resolveCascadeTier,
  routeModelCall,
  withJobLimit,
  type Lane,
  type RouteDecision,
  type RouteRefusal,
  type RoutingContext,
} from '@ambrosio/domain-platform';
import { appError, hashPayload, type Result, err, ok } from '@ambrosio/kernel';
import {
  isToggleModeOn,
  type CascadeTier,
  type Classification,
  type ModelProfiles,
} from '@ambrosio/schemas';

import type {
  ModelEvalResults,
  ModelOutputCache,
  ModelProfilesSource,
  ModelProviders,
  ModelRunRepository,
  ProfileEvalResult,
  RouteProviderKind,
} from './ports/models';

export type BatchJob = {
  readonly lane: Lane;
  readonly jobType: string;
  readonly params?: Record<string, unknown>;
  readonly input: unknown;
  readonly classification: unknown;
  readonly containsCode: boolean;
  readonly budgetWindow: string;
  /** True when code could do the job; the router then refuses so the caller runs code. */
  readonly deterministicPossible?: boolean;
  /** Cheapest tier the job contract accepts; defaults to `L1`. */
  readonly minTier?: CascadeTier;
  /** Where the output is stored; sidecar work can be confined to local models. */
  readonly storageScope?: 'brain' | 'external_sidecar' | 'ephemeral';
};

export type BatchResult = {
  readonly output: unknown;
  readonly provider: RouteProviderKind;
  readonly tier: CascadeTier;
  readonly model: string;
  readonly inputHash: string;
  readonly tokens: number;
  readonly cost: number;
  readonly cacheHit: boolean;
  readonly latencyMs: number;
  readonly fallbackFrom?: RouteProviderKind;
  readonly refusals?: readonly RouteRefusal[];
};

interface ModelRouterPorts {
  readonly profiles: ModelProfilesSource;
  readonly providers: ModelProviders;
  readonly runs: ModelRunRepository;
  readonly cache: ModelOutputCache;
  readonly evals: ModelEvalResults;
}

function collapseToggleMode(mode: ReturnType<AppDeps['toggles']['mode']>): boolean {
  return isToggleModeOn(mode);
}

function buildRoutingContext(
  bundle: { profiles: ModelProfiles; modelClassMapping: RoutingContext['modelClassMapping'] },
  deps: Pick<AppDeps, 'toggles' | 'settings'>,
  cursorAvailable: boolean,
  apiApproved: boolean,
): RoutingContext {
  return {
    profiles: bundle.profiles,
    modelClassMapping: bundle.modelClassMapping,
    toggles: {
      modelsLocal: collapseToggleMode(deps.toggles.mode('models.local')),
      modelsApi: collapseToggleMode(deps.toggles.mode('models.api')),
      allowedHarnesses: deps.settings.get('harness.allowed'),
      brainEmbeddingsEnabled: collapseToggleMode(deps.toggles.mode('brain.embeddings.enabled')),
      retrievalRerank: collapseToggleMode(deps.toggles.mode('retrieval.rerank')),
    },
    evalResults: {},
    cursorAvailable,
    apiApproved,
  };
}

function enrichEvalResults(
  ctx: RoutingContext,
  jobType: string,
  evals: ModelEvalResults,
): RoutingContext {
  const candidateIds = [
    `${jobType}:filter`,
    `${jobType}:decision`,
    `${jobType}:local`,
    `${jobType}:api`,
    `${jobType}:cursor`,
  ];
  const evalResults: Record<string, ProfileEvalResult> = {};
  for (const id of candidateIds) {
    const result = evals.forCandidate(id);
    if (result !== undefined) {
      evalResults[id] = result;
    }
  }
  return { ...ctx, evalResults };
}

function resolveModelName(
  decision: RouteDecision,
  mapping: RoutingContext['modelClassMapping'],
): string {
  if (decision.model !== undefined) {
    return decision.model;
  }
  if (decision.modelClass !== undefined) {
    const mapped = mapping[decision.modelClass];
    if (mapped !== undefined) {
      return mapped.model;
    }
    return decision.modelClass;
  }
  return 'unknown';
}

function cacheInputHash(
  job: BatchJob,
  provider: RouteProviderKind,
  model: string,
  params: Record<string, unknown> | undefined,
): string {
  return hashPayload({
    jobType: job.jobType,
    provider,
    model,
    params: params ?? {},
    input: job.input,
  });
}

function outputMayBeCached(
  outputClassification: Classification,
  jobClassification: unknown,
  profiles: ModelProfiles,
): boolean {
  const parsedJob = parseClassificationOrRestricted(jobClassification);
  if (parsedJob === 'restricted') {
    return false;
  }
  if (profiles.dataPolicy.neverSend.includes(parsedJob)) {
    return false;
  }
  if (outputClassification === 'restricted') {
    return false;
  }
  if (profiles.dataPolicy.neverSend.some((entry) => entry === outputClassification)) {
    return false;
  }
  const allowed = profiles.dataPolicy.allowedClassifications;
  for (const allowedClass of allowed) {
    if (allowedClass === outputClassification) {
      return true;
    }
  }
  return false;
}

function providerFailureMayFallback(code: string): boolean {
  return code === 'unavailable' || code === 'timeout';
}

function jobParams(profiles: ModelProfiles, job: BatchJob): Record<string, unknown> | undefined {
  const fromProfile = profiles.jobs[job.jobType]?.params;
  if (fromProfile !== undefined) {
    return fromProfile;
  }
  return job.params;
}

export class ModelRouterService {
  private readonly clock: AppDeps['clock'];
  private readonly uow: AppDeps['uow'];
  private readonly toggles: AppDeps['toggles'];
  private readonly settings: AppDeps['settings'];
  private readonly logger: AppDeps['logger'];
  private readonly profiles: ModelProfilesSource;
  private readonly providers: ModelProviders;
  private readonly runs: ModelRunRepository;
  private readonly cache: ModelOutputCache;
  private readonly evals: ModelEvalResults;

  constructor(deps: AppDeps, ports: ModelRouterPorts) {
    this.clock = deps.clock;
    this.uow = deps.uow;
    this.toggles = deps.toggles;
    this.settings = deps.settings;
    this.logger = deps.logger;
    this.profiles = ports.profiles;
    this.providers = ports.providers;
    this.runs = ports.runs;
    this.cache = ports.cache;
    this.evals = ports.evals;
  }

  async run(ctx: UseCaseContext, job: BatchJob): Promise<Result<BatchResult>> {
    if (job.lane === 'interactive') {
      return err(
        appError(
          'invariant_violated',
          'Interactive work must use the agent gateway, not the model router.',
        ),
      );
    }

    const loaded = await this.profiles.load(ctx);
    if (!loaded.ok) {
      return loaded;
    }

    const cascade = this.resolveTier(job, loaded.value.profiles);
    if (!cascade.ok) {
      return cascade;
    }
    const { tier, maxTier } = cascade.value;
    if (tier === 'L0') {
      return err(
        appError('precondition_failed', 'This job must run as code, not as a model call.', {
          reason: 'deterministic_path_required',
          jobType: job.jobType,
        }),
      );
    }
    const localTier = tier === 'L1' || tier === 'L2';

    const routingCtx = enrichEvalResults(
      buildRoutingContext(
        loaded.value,
        { toggles: this.toggles, settings: this.settings },
        !localTier,
        false,
      ),
      job.jobType,
      this.evals,
    );

    const route = routeModelCall(
      {
        lane: 'background',
        jobType: job.jobType,
        classification: job.classification,
        containsCode: job.containsCode,
      },
      routingCtx,
    );

    if (!route.ok) {
      return route;
    }

    const decision = route.value;
    if (localTier && (decision.provider === 'cursor' || decision.provider === 'api')) {
      return err(
        appError('unavailable', 'The resolved local tier has no permitted local provider.', {
          reason: 'local_tier_provider_unavailable',
          tier,
          jobType: job.jobType,
        }),
      );
    }
    const model = resolveModelName(decision, loaded.value.modelClassMapping);
    const params = jobParams(loaded.value.profiles, job);
    const inputHash = cacheInputHash(job, decision.provider, model, params);

    const cacheLookupStartedMs = this.clock.now().getTime();
    const cacheResult = await this.uow.run((tx) => this.cache.get(tx, inputHash));
    if (!cacheResult.ok) {
      return cacheResult;
    }
    if (cacheResult.value !== null) {
      const latencyMs = Math.max(0, this.clock.now().getTime() - cacheLookupStartedMs);
      const recorded = await this.recordRun({
        job: job.jobType,
        provider: decision.provider,
        tier,
        model,
        inputHash,
        tokens: 0,
        cost: 0,
        latencyMs,
        cacheHit: true,
      });
      if (!recorded.ok) {
        return recorded;
      }
      return ok({
        output: cacheResult.value.output,
        provider: decision.provider,
        tier,
        model,
        inputHash,
        tokens: 0,
        cost: 0,
        cacheHit: true,
        latencyMs,
        ...(decision.refusals !== undefined && decision.refusals.length > 0
          ? { refusals: decision.refusals }
          : {}),
      });
    }

    const budgetCheck = await this.checkJobBudget(job, loaded.value.profiles);
    if (!budgetCheck.ok) {
      await this.recordRun({
        job: job.jobType,
        provider: decision.provider,
        tier,
        model,
        inputHash,
        tokens: 0,
        cost: 0,
        latencyMs: 0,
        cacheHit: false,
      });
      return budgetCheck;
    }

    return this.invokeProvider(job, decision, model, params, inputHash, loaded.value, {
      tier,
      maxTier,
    });
  }

  private async checkJobBudget(job: BatchJob, profiles: ModelProfiles): Promise<Result<void>> {
    const profile = profiles.jobs[job.jobType];
    const nightlyMinutes = profile?.budget?.nightlyMinutes;
    if (nightlyMinutes === undefined) {
      return ok(undefined);
    }
    const spentResult = await this.uow.run((tx) =>
      this.runs.spentInWindow(tx, job.jobType, job.budgetWindow),
    );
    if (!spentResult.ok) {
      return spentResult;
    }
    let ledger = emptyBudgetLedger();
    const withLimit = withJobLimit(ledger, job.jobType, { minutes: nightlyMinutes });
    if (!withLimit.ok) {
      return withLimit;
    }
    ledger = withLimit.value;
    ledger = {
      jobLimits: ledger.jobLimits,
      windowSpend: {
        ...ledger.windowSpend,
        [`${job.jobType}\u0000${job.budgetWindow}`]: spentResult.value,
      },
    };
    return checkBudget(ledger, job.jobType, job.budgetWindow, { minutes: 1 });
  }

  private async invokeProvider(
    job: BatchJob,
    decision: RouteDecision,
    model: string,
    params: Record<string, unknown> | undefined,
    inputHash: string,
    bundle: { profiles: ModelProfiles; modelClassMapping: RoutingContext['modelClassMapping'] },
    cascade: { tier: CascadeTier; maxTier: CascadeTier },
  ): Promise<Result<BatchResult>> {
    const startedMs = this.clock.now().getTime();
    let provider: RouteProviderKind = decision.provider;
    let activeModel = model;
    let activeInputHash = inputHash;
    let activeTier = cascade.tier;
    let fallbackFrom: RouteProviderKind | undefined;
    const refusals = decision.refusals;

    let callResult = await this.providers.call(provider, activeModel, params, job.input);

    if (
      !callResult.ok &&
      providerFailureMayFallback(callResult.error.code) &&
      provider !== 'cursor' &&
      cascade.maxTier === 'L3'
    ) {
      const jobProfile = bundle.profiles.jobs[job.jobType];
      if (jobProfile?.fallback === 'cursor') {
        fallbackFrom = provider;
        this.logger.warn('Model provider failed; retrying once on Cursor.', {
          jobType: job.jobType,
          provider,
          code: callResult.error.code,
        });
        provider = 'cursor';
        activeTier = 'L3';
        activeModel = resolveModelName(
          { provider: 'cursor', modelClass: jobProfile.modelClass, refusals },
          bundle.modelClassMapping,
        );
        activeInputHash = cacheInputHash(job, provider, activeModel, params);
        callResult = await this.providers.call(provider, activeModel, params, job.input);
      }
    }

    const latencyMs = Math.max(0, this.clock.now().getTime() - startedMs);

    if (!callResult.ok) {
      await this.recordRun({
        job: job.jobType,
        provider,
        tier: activeTier,
        model: activeModel,
        inputHash: activeInputHash,
        tokens: 0,
        cost: 0,
        latencyMs,
        cacheHit: false,
      });
      return callResult;
    }

    const recorded = await this.recordRun({
      job: job.jobType,
      provider,
      tier: activeTier,
      model: activeModel,
      inputHash: activeInputHash,
      tokens: callResult.value.tokens,
      cost: callResult.value.cost,
      latencyMs,
      cacheHit: false,
    });
    if (!recorded.ok) {
      return recorded;
    }

    if (
      outputMayBeCached(callResult.value.outputClassification, job.classification, bundle.profiles)
    ) {
      const stored = await this.uow.run((tx) =>
        this.cache.put(tx, {
          job: job.jobType,
          provider,
          model: activeModel,
          inputHash: activeInputHash,
          output: callResult.value.output,
          classification: callResult.value.outputClassification,
          expiresAt: null,
        }),
      );
      if (!stored.ok) {
        return stored;
      }
    }

    return ok({
      output: callResult.value.output,
      provider,
      tier: activeTier,
      model: activeModel,
      inputHash: activeInputHash,
      tokens: callResult.value.tokens,
      cost: callResult.value.cost,
      cacheHit: false,
      latencyMs,
      ...(fallbackFrom !== undefined ? { fallbackFrom, refusals } : {}),
      ...(fallbackFrom === undefined && refusals !== undefined && refusals.length > 0
        ? { refusals }
        : {}),
    });
  }

  private resolveTier(
    job: BatchJob,
    profiles: ModelProfiles,
  ): Result<{ tier: CascadeTier; maxTier: CascadeTier }> {
    const modelsLocal = this.toggles.isOn('models.local');
    const profile = profiles.jobs[job.jobType];
    const localReady =
      modelsLocal &&
      profile?.provider === 'local' &&
      this.evals.forCandidate(`${job.jobType}:local`)?.passed === true;
    return resolveCascadeTier(
      {
        id: job.jobType,
        deterministicPossible: job.deterministicPossible ?? false,
        minTier: job.minTier ?? 'L1',
      },
      {
        airgapped: this.toggles.isOn('workspace.airgap'),
        storageScope: job.storageScope ?? 'brain',
        airgapSidecars: this.toggles.isOn('models.local.airgapSidecars'),
        modelsLocal: modelsLocal ? 'on' : 'off',
        classification: parseClassificationOrRestricted(job.classification),
        available: { L1: localReady, L2: localReady, L3: true },
      },
    );
  }

  private recordRun(row: {
    job: string;
    provider: RouteProviderKind;
    tier: CascadeTier;
    model: string;
    inputHash: string;
    tokens: number;
    cost: number;
    latencyMs: number;
    cacheHit: boolean;
  }): Promise<Result<void>> {
    return this.uow.run((tx) => this.runs.record(tx, row));
  }
}
