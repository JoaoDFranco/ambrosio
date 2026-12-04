// SPDX-License-Identifier: Apache-2.0
import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import {
  InMemoryUnitOfWork,
  RecordingEventSink,
  StaticSettings,
  StaticToggles,
  newRecordingLogger,
} from '@ambrosio/app-kit/testing';
import { appError, err, hashPayload, ok } from '@ambrosio/kernel';
import type { ModelProfiles } from '@ambrosio/schemas';
import { describe, expect, it } from 'vitest';

import { ModelRouterService } from './model-router';
import {
  FakeModelProviders,
  InMemoryModelOutputCache,
  InMemoryModelRuns,
  MapModelEvalResults,
  StaticModelProfilesSource,
} from './testing/gateway-fakes';

const WORKSPACE = '22222222-2222-4222-8222-222222222222';
const REQUEST = '33333333-3333-4333-8333-333333333333';
const ctx: UseCaseContext = { actor: 'test', workspaceId: WORKSPACE, requestId: REQUEST };

const profiles: ModelProfiles = {
  jobs: {
    decision: {
      provider: 'local',
      model: 'small-local-model',
      fallback: 'cursor',
      budget: { nightlyMinutes: 30 },
    },
    extraction: {
      provider: 'local',
      model: 'mid-local-model',
      params: { temperature: 0 },
      fallback: 'cursor',
    },
    summary: { provider: 'local', model: 'mid-local-model', fallback: 'cursor' },
    judge: { provider: 'cursor', modelClass: 'deep-reasoner' },
    embedding: { provider: 'local', model: 'local-embedding-model', enabled: false },
  },
  dataPolicy: {
    allowCode: true,
    allowedClassifications: ['internal', 'confidential'],
    neverSend: ['restricted', 'customer-data'],
  },
  providers: {
    local: { baseUrl: 'http://127.0.0.1:11434/v1' },
    api: { enabled: false, approvedProviderRequired: true },
  },
};

const mapping = {
  'deep-reasoner': { model: 'Opus 4.8', thinkingLevel: 'high' as const },
};

function buildRouter(deps: AppDeps, providers: FakeModelProviders, runs: InMemoryModelRuns) {
  return new ModelRouterService(deps, {
    profiles: new StaticModelProfilesSource({ profiles, modelClassMapping: mapping }),
    providers,
    runs,
    cache: new InMemoryModelOutputCache(),
    evals: new MapModelEvalResults({ 'extraction:local': { passed: true } }),
  });
}

function buildDeps(toggles: StaticToggles): AppDeps {
  return {
    clock: { now: () => new Date('2026-01-01T12:00:00.000Z') },
    ids: { next: () => '00000000-0000-4000-8000-000000000001' },
    uow: new InMemoryUnitOfWork(),
    events: new RecordingEventSink(),
    settings: new StaticSettings(),
    toggles,
    logger: newRecordingLogger(),
  };
}

describe('ModelRouterService cache', () => {
  it('returns a cache hit without calling the provider and records cache_hit on the run row', async () => {
    const toggles = new StaticToggles({ 'models.local': 'on' });
    const providers = new FakeModelProviders();
    const runs = new InMemoryModelRuns();
    const service = new ModelRouterService(buildDeps(toggles), {
      profiles: new StaticModelProfilesSource({ profiles, modelClassMapping: mapping }),
      providers,
      runs,
      cache: new InMemoryModelOutputCache(),
      evals: new MapModelEvalResults({ 'extraction:local': { passed: true } }),
    });

    const job = {
      lane: 'background' as const,
      jobType: 'extraction',
      input: { text: 'same' },
      classification: 'internal',
      containsCode: false,
      budgetWindow: 'night-1',
    };

    const first = await service.run(ctx, job);
    expect(first.ok).toBe(true);
    expect(providers.calls).toHaveLength(1);

    const second = await service.run(ctx, job);
    expect(second.ok).toBe(true);
    expect(providers.calls).toHaveLength(1);
    if (second.ok) {
      expect(second.value.cacheHit).toBe(true);
    }
    expect(runs.rows.some((row) => row.cacheHit)).toBe(true);
  });
});

describe('ModelRouterService policy and routing', () => {
  it('returns forbidden for restricted content without calling a provider', async () => {
    const providers = new FakeModelProviders();
    const service = buildRouter(buildDeps(new StaticToggles()), providers, new InMemoryModelRuns());
    const result = await service.run(ctx, {
      lane: 'background',
      jobType: 'extraction',
      input: { secret: true },
      classification: 'restricted',
      containsCode: false,
      budgetWindow: 'night-1',
    });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('forbidden');
    expect(providers.calls).toHaveLength(0);
  });

  it('refuses interactive lane jobs with invariant_violated', async () => {
    const providers = new FakeModelProviders();
    const service = buildRouter(buildDeps(new StaticToggles()), providers, new InMemoryModelRuns());
    const result = await service.run(ctx, {
      lane: 'interactive',
      jobType: 'summary',
      input: {},
      classification: 'internal',
      containsCode: false,
      budgetWindow: 'night-1',
    });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('invariant_violated');
  });

  it('falls back to Cursor when the local provider is unavailable', async () => {
    const toggles = new StaticToggles({ 'models.local': 'on' });
    const providers = new FakeModelProviders();
    providers.onCall((call) => {
      if (call.provider === 'local') {
        return Promise.resolve(err(appError('unavailable', 'Local model server is down.')));
      }
      return Promise.resolve(
        ok({
          output: { ok: true },
          tokens: 2,
          cost: 0,
          outputClassification: 'internal',
        }),
      );
    });

    const service = buildRouter(buildDeps(toggles), providers, new InMemoryModelRuns());
    const result = await service.run(ctx, {
      lane: 'background',
      jobType: 'extraction',
      input: { text: 'work' },
      classification: 'internal',
      containsCode: false,
      budgetWindow: 'night-1',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.provider).toBe('cursor');
    expect(result.value.fallbackFrom).toBe('local');
  });

  it('returns budget_exceeded when nightly minutes are exhausted', async () => {
    const toggles = new StaticToggles({ 'models.local': 'on' });
    const providers = new FakeModelProviders();
    const runs = new InMemoryModelRuns();
    runs.setSpent({ minutes: 30, tokens: 0, cost: 0 });
    const service = new ModelRouterService(buildDeps(toggles), {
      profiles: new StaticModelProfilesSource({ profiles, modelClassMapping: mapping }),
      providers,
      runs,
      cache: new InMemoryModelOutputCache(),
      evals: new MapModelEvalResults({ 'decision:local': { passed: true } }),
    });
    const result = await service.run(ctx, {
      lane: 'background',
      jobType: 'decision',
      input: { text: 'decide' },
      classification: 'internal',
      containsCode: false,
      budgetWindow: 'night-1',
    });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('budget_exceeded');
    expect(providers.calls).toHaveLength(0);
    expect(runs.rows).toHaveLength(1);
  });

  it('routes judge jobs to Cursor with default toggles', async () => {
    const providers = new FakeModelProviders();
    const runs = new InMemoryModelRuns();
    const service = buildRouter(buildDeps(new StaticToggles()), providers, runs);
    const result = await service.run(ctx, {
      lane: 'background',
      jobType: 'judge',
      input: { case: 'review' },
      classification: 'internal',
      containsCode: false,
      budgetWindow: 'night-1',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.provider).toBe('cursor');
    expect(providers.calls).toHaveLength(1);
    expect(runs.rows).toHaveLength(1);
  });

  it('returns forbidden for a Cursor-bound judge job when harness.allowed excludes cursor', async () => {
    const providers = new FakeModelProviders();
    const runs = new InMemoryModelRuns();
    const deps = {
      ...buildDeps(new StaticToggles()),
      settings: new StaticSettings({ 'harness.allowed': ['claude-code'] }),
    };
    const service = buildRouter(deps, providers, runs);
    const result = await service.run(ctx, {
      lane: 'background',
      jobType: 'judge',
      input: { case: 'review' },
      classification: 'internal',
      containsCode: false,
      budgetWindow: 'night-1',
    });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('forbidden');
    expect(providers.calls).toHaveLength(0);
  });

  it('returns toggle_off for embedding jobs when local models are disabled', async () => {
    const providers = new FakeModelProviders();
    const runs = new InMemoryModelRuns();
    const service = buildRouter(buildDeps(new StaticToggles()), providers, runs);
    const result = await service.run(ctx, {
      lane: 'background',
      jobType: 'embedding',
      input: { text: 'embed me' },
      classification: 'internal',
      containsCode: false,
      budgetWindow: 'night-1',
    });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('toggle_off');
    expect(providers.calls).toHaveLength(0);
    expect(runs.rows).toHaveLength(0);
  });

  it('records a usage row when the provider call fails without fallback', async () => {
    const toggles = new StaticToggles({ 'models.local': 'on' });
    const providers = new FakeModelProviders();
    providers.onCall(() =>
      Promise.resolve(err(appError('validation_failed', 'Bad provider input.'))),
    );
    const runs = new InMemoryModelRuns();
    const service = buildRouter(buildDeps(toggles), providers, runs);
    const result = await service.run(ctx, {
      lane: 'background',
      jobType: 'extraction',
      input: { text: 'work' },
      classification: 'internal',
      containsCode: false,
      budgetWindow: 'night-1',
    });
    expect(result.ok).toBe(false);
    expect(runs.rows).toHaveLength(1);
    expect(runs.rows[0]?.cacheHit).toBe(false);
  });

  it('records a usage row when falling back to Cursor', async () => {
    const toggles = new StaticToggles({ 'models.local': 'on' });
    const providers = new FakeModelProviders();
    providers.onCall((call) => {
      if (call.provider === 'local') {
        return Promise.resolve(err(appError('unavailable', 'Local model server is down.')));
      }
      return Promise.resolve(
        ok({
          output: { ok: true },
          tokens: 2,
          cost: 0,
          outputClassification: 'internal',
        }),
      );
    });
    const runs = new InMemoryModelRuns();
    const service = buildRouter(buildDeps(toggles), providers, runs);
    await service.run(ctx, {
      lane: 'background',
      jobType: 'extraction',
      input: { text: 'work' },
      classification: 'internal',
      containsCode: false,
      budgetWindow: 'night-1',
    });
    expect(runs.rows).toHaveLength(1);
    expect(runs.rows[0]?.provider).toBe('cursor');
  });

  it('does not cache restricted provider output', async () => {
    const toggles = new StaticToggles({ 'models.local': 'on' });
    const providers = new FakeModelProviders();
    providers.onCall(() =>
      Promise.resolve(
        ok({
          output: { secret: true },
          tokens: 1,
          cost: 0,
          outputClassification: 'restricted',
        }),
      ),
    );
    const cache = new InMemoryModelOutputCache();
    const service = new ModelRouterService(buildDeps(toggles), {
      profiles: new StaticModelProfilesSource({ profiles, modelClassMapping: mapping }),
      providers,
      runs: new InMemoryModelRuns(),
      cache,
      evals: new MapModelEvalResults({ 'extraction:local': { passed: true } }),
    });
    const job = {
      lane: 'background' as const,
      jobType: 'extraction',
      input: { text: 'sensitive' },
      classification: 'internal',
      containsCode: false,
      budgetWindow: 'night-1',
    };
    await service.run(ctx, job);
    await service.run(ctx, job);
    expect(providers.calls).toHaveLength(2);
  });
});

describe('ModelRouterService input hash stability', () => {
  it('uses the same hash for identical job payloads', async () => {
    const toggles = new StaticToggles({ 'models.local': 'on' });
    const providers = new FakeModelProviders();
    const service = buildRouter(buildDeps(toggles), providers, new InMemoryModelRuns());
    const job = {
      lane: 'background' as const,
      jobType: 'extraction',
      input: { text: 'same' },
      classification: 'internal',
      containsCode: false,
      budgetWindow: 'night-1',
    };
    const first = await service.run(ctx, job);
    const second = await service.run(ctx, job);
    expect(first.ok && second.ok).toBe(true);
    if (!first.ok || !second.ok) {
      return;
    }
    expect(first.value.inputHash).toBe(second.value.inputHash);
    expect(first.value.inputHash).toBe(
      hashPayload({
        jobType: 'extraction',
        provider: 'local',
        model: 'mid-local-model',
        params: { temperature: 0 },
        input: job.input,
      }),
    );
  });
});

describe('ModelRouterService cascade tiers', () => {
  const base = {
    lane: 'background' as const,
    input: { text: 'work' },
    classification: 'internal',
    containsCode: false,
    budgetWindow: 'night-1',
  };

  it('returns precondition_failed for a job that code can do and calls no provider', async () => {
    const providers = new FakeModelProviders();
    const runs = new InMemoryModelRuns();
    const service = buildRouter(
      buildDeps(new StaticToggles({ 'models.local': 'on' })),
      providers,
      runs,
    );
    const result = await service.run(ctx, {
      ...base,
      jobType: 'extraction',
      deterministicPossible: true,
    });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('precondition_failed');
    expect(result.error.details?.reason).toBe('deterministic_path_required');
    expect(providers.calls).toHaveLength(0);
  });

  it('returns the cascade error for an air-gapped sidecar job with no local profile and never calls a provider', async () => {
    const providers = new FakeModelProviders();
    const service = buildRouter(
      buildDeps(new StaticToggles({ 'models.local': 'on' })),
      providers,
      new InMemoryModelRuns(),
    );
    const result = await service.run(ctx, {
      ...base,
      jobType: 'judge',
      storageScope: 'external_sidecar',
    });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('unavailable');
    expect(result.error.details?.reason).toBe('local_runtime_unavailable_for_airgapped_sidecar');
    expect(providers.calls).toHaveLength(0);
  });

  it('routes a confidential job that is not air-gapped to L2 when a local profile has passed its evaluation', async () => {
    const providers = new FakeModelProviders();
    const runs = new InMemoryModelRuns();
    const service = buildRouter(
      buildDeps(new StaticToggles({ 'models.local': 'on' })),
      providers,
      runs,
    );
    const result = await service.run(ctx, {
      ...base,
      jobType: 'extraction',
      classification: 'confidential',
      minTier: 'L2',
    });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.tier).toBe('L2');
    expect(result.value.provider).toBe('local');
    expect(runs.rows[0]?.tier).toBe('L2');
  });

  it('keeps the existing route at L3 when no local profile is available', async () => {
    const providers = new FakeModelProviders();
    const service = buildRouter(buildDeps(new StaticToggles()), providers, new InMemoryModelRuns());
    const result = await service.run(ctx, { ...base, jobType: 'judge' });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.tier).toBe('L3');
    expect(result.value.provider).toBe('cursor');
  });
});
