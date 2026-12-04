// SPDX-License-Identifier: Apache-2.0
// The background model router of a workspace and the profile catalogue read through it. The
// router, its run log and its output cache are real; the profile source and the provider adapter
// answer `unavailable` until an implementation exists, so every model call fails closed.

import { PgModelOutputCacheRepository, PgModelRunRepository } from '@ambrosio/adapters/postgres';
import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import {
  ModelRouterService,
  type ModelProfilesSource,
  type ModelProviders,
} from '@ambrosio/app-platform';
import { ok, type Clock, type Result } from '@ambrosio/kernel';
import type { Classification } from '@ambrosio/schemas';

import type { ClassifiedRouterScope } from '../wiring/bridge-call.js';
import type { ModelProfileCatalog, ResolvedModelProfile } from '../wiring/eval-bridges.js';

import { budgetWindowOf, NoRecordedModelEvals } from './support.js';
import { unavailablePort } from './unavailable.js';

/**
 * Resolves model profiles from the router's profile source. A job profile counts as configured
 * when it is enabled, names a model (directly or through its class) and declares the output cap
 * the evaluation answers are locked to.
 */
export class ProfilesCatalog implements ModelProfileCatalog {
  readonly #source: ModelProfilesSource;
  readonly #ctx: UseCaseContext;

  constructor(source: ModelProfilesSource, ctx: UseCaseContext) {
    this.#source = source;
    this.#ctx = ctx;
  }

  byId(profileId: string): Promise<Result<ResolvedModelProfile | null>> {
    return this.#resolve(profileId);
  }

  forJobType(jobType: string): Promise<Result<ResolvedModelProfile | null>> {
    return this.#resolve(jobType);
  }

  async #resolve(jobType: string): Promise<Result<ResolvedModelProfile | null>> {
    const loaded = await this.#source.load(this.#ctx);
    if (!loaded.ok) {
      return loaded;
    }
    const profile = loaded.value.profiles.jobs[jobType];
    if (profile === undefined || profile.enabled === false) {
      return ok(null);
    }
    const mapped =
      profile.modelClass === undefined
        ? undefined
        : loaded.value.modelClassMapping[profile.modelClass]?.model;
    const modelId = profile.model ?? mapped;
    const maxOutputTokens = profile.params?.['maxOutputTokens'];
    if (
      modelId === undefined ||
      typeof maxOutputTokens !== 'number' ||
      !Number.isInteger(maxOutputTokens) ||
      maxOutputTokens < 1
    ) {
      return ok(null);
    }
    return ok({ profileId: jobType, kind: profile.provider, modelId, maxOutputTokens });
  }
}

export type ModelStack = {
  readonly router: ModelRouterService;
  readonly catalog: ModelProfileCatalog;
  /** Capabilities that stay unavailable, each with the reason. */
  readonly gaps: Readonly<Record<string, string>>;
};

export type ModelStackInput = {
  readonly deps: AppDeps;
  readonly ctx: UseCaseContext;
};

export function buildModelStack(input: ModelStackInput): ModelStack {
  const profiles = unavailablePort<ModelProfilesSource>('Model profiles');
  const router = new ModelRouterService(input.deps, {
    profiles,
    providers: unavailablePort<ModelProviders>('Model providers'),
    runs: new PgModelRunRepository(),
    cache: new PgModelOutputCacheRepository(),
    evals: new NoRecordedModelEvals(),
  });
  return {
    router,
    catalog: new ProfilesCatalog(profiles, input.ctx),
    gaps: {
      modelProfiles: 'No source turns the loaded packs into model profiles and a class mapping',
      modelProviders: 'No provider adapter accepts the parameters the router sends',
    },
  };
}

/**
 * The scope router-backed jobs run under. The budget window is read at each call, so a long-lived
 * service always spends against the current day.
 */
export function classifiedRouterScope(
  ctx: UseCaseContext,
  clock: Clock,
  classification: Classification,
): ClassifiedRouterScope {
  return {
    ctx,
    classification,
    containsCode: true,
    get budgetWindow(): string {
      return budgetWindowOf(clock);
    },
  };
}
