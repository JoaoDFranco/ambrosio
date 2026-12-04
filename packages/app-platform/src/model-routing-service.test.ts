// SPDX-License-Identifier: Apache-2.0
import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import {
  InMemoryUnitOfWork,
  RecordingEventSink,
  StaticSettings,
  StaticToggles,
  newRecordingLogger,
} from '@ambrosio/app-kit/testing';
import {
  DEFAULT_CAPABILITY_ROUTES,
  SINGLE_FAMILY_FALLBACK_BANNER,
  TASK_CAPABILITIES,
  type RouteOutcome,
} from '@ambrosio/domain-platform';
import { ok } from '@ambrosio/kernel';
import type { LocalModelProfile, ModelFamilyRef } from '@ambrosio/schemas';
import { describe, expect, it } from 'vitest';

import { ModelRoutingService, type RoutingPolicySource } from './model-routing-service';
import { InMemoryLocalModelProfiles, StaticFrontierFamilies } from './testing/local-models-fakes';

const ctx: UseCaseContext = {
  actor: 'test',
  workspaceId: '22222222-2222-4222-8222-222222222222',
  requestId: '33333333-3333-4333-8333-333333333333',
};

const cloudA: ModelFamilyRef = { familyId: 'cloud-a', kind: 'frontier_cloud' };
const cloudB: ModelFamilyRef = { familyId: 'cloud-b', kind: 'frontier_cloud' };

function profile(
  id: string,
  familyId: string,
  billions: number,
  tier: 'L1' | 'L2' = 'L2',
): LocalModelProfile {
  return {
    id,
    modelId: id,
    family: { familyId, kind: 'open_weight', parameterBillions: billions },
    runtime: 'ollama',
    locator: `models/${id}`,
    weightsSha256: `sha256:${'a'.repeat(64)}`,
    license: 'Apache-2.0',
    licenseApproved: true,
    parameterBillions: billions,
    contextTokens: 8192,
    quantization: 'q4',
    hardwareTier: 'gb_16_32',
    assignedTier: tier,
    jobs: ['extraction'],
    eligibleToClose: false,
    verifiedAt: '2026-01-01T00:00:00.000Z',
  };
}

function build(options: {
  families?: readonly ModelFamilyRef[];
  profiles?: readonly LocalModelProfile[];
  toggles?: ConstructorParameters<typeof StaticToggles>[0];
  routing?: 'benchmark_max' | 'single_family' | 'custom';
  policy?: unknown;
}): ModelRoutingService {
  const deps: AppDeps = {
    clock: { now: () => new Date('2026-01-01T12:00:00.000Z') },
    ids: { next: () => '00000000-0000-4000-8000-000000000001' },
    uow: new InMemoryUnitOfWork(),
    events: new RecordingEventSink(),
    settings: new StaticSettings({ 'harnesses.routingPolicy': options.routing ?? 'benchmark_max' }),
    toggles: new StaticToggles({ 'models.local': 'on', ...options.toggles }),
    logger: newRecordingLogger(),
  };
  const policy: RoutingPolicySource = {
    load: () => Promise.resolve(ok((options.policy ?? null) as never)),
  };
  return new ModelRoutingService(deps, {
    families: new StaticFrontierFamilies(options.families ?? [cloudA, cloudB]),
    profiles: new InMemoryLocalModelProfiles(options.profiles ?? []),
    policy,
  });
}

function unwrap(result: { ok: boolean }): RouteOutcome {
  if (!result.ok) {
    throw new Error('expected an ok result');
  }
  return (result as unknown as { value: RouteOutcome }).value;
}

describe('ModelRoutingService', () => {
  it('routes every capability to its default frontier role at maximum reasoning', async () => {
    const service = build({});
    for (const capability of TASK_CAPABILITIES) {
      const outcome = unwrap(await service.route(ctx, { capability, storageScope: 'brain' }));
      expect(outcome.role).toBe(DEFAULT_CAPABILITY_ROUTES[capability]);
      expect(outcome.reasoningTier).toBe('max');
      expect(outcome.tier).toBe('L3');
    }
  });

  it('lets a custom policy send a carbon capability to opus and an opus capability to carbon', async () => {
    const service = build({
      routing: 'custom',
      policy: { root_cause_analysis: 'opus_max', fixer_round: 'carbon_max' },
    });
    const rca = unwrap(
      await service.route(ctx, { capability: 'root_cause_analysis', storageScope: 'brain' }),
    );
    const fixer = unwrap(
      await service.route(ctx, { capability: 'fixer_round', storageScope: 'brain' }),
    );
    expect(rca.role).toBe('opus_max');
    expect(fixer.role).toBe('carbon_max');
  });

  it('pairs a single cloud family with a local profile of at least 27B as critic', async () => {
    const service = build({ families: [cloudA], profiles: [profile('big', 'open-x', 32)] });
    const outcome = unwrap(await service.critic(ctx, { author: cloudA, storageScope: 'brain' }));
    expect(outcome.family.familyId).toBe('open-x');
    expect(outcome.banners).toEqual([]);
  });

  it('routes cross-family critics between two local families with no cloud family', async () => {
    const service = build({
      families: [],
      profiles: [profile('one', 'open-x', 8), profile('two', 'open-y', 8)],
    });
    const author = { familyId: 'open-x', kind: 'open_weight', parameterBillions: 8 } as const;
    const outcome = unwrap(await service.critic(ctx, { author, storageScope: 'brain' }));
    expect(outcome.family.familyId).toBe('open-y');
  });

  it('carries the single-family banner when only one family is installed', async () => {
    const service = build({ families: [cloudA] });
    const outcome = unwrap(await service.critic(ctx, { author: cloudA, storageScope: 'brain' }));
    expect(outcome.banners).toContain(SINGLE_FAMILY_FALLBACK_BANNER);
  });

  it('offers no frontier route when the workspace is air-gapped', async () => {
    const service = build({
      toggles: { 'workspace.airgap': 'on' },
      profiles: [profile('local', 'open-x', 8)],
    });
    const outcome = unwrap(
      await service.route(ctx, { capability: 'root_cause_analysis', storageScope: 'brain' }),
    );
    expect(outcome.tier).not.toBe('L3');
  });

  it('offers no frontier route for external sidecar storage', async () => {
    const service = build({ profiles: [profile('local', 'open-x', 8)] });
    const outcome = unwrap(
      await service.route(ctx, { capability: 'fixer_round', storageScope: 'external_sidecar' }),
    );
    expect(outcome.tier).toBe('L2');
  });

  it('fails closed when air-gapped with no local model', async () => {
    const service = build({ toggles: { 'workspace.airgap': 'on' } });
    const result = await service.route(ctx, { capability: 'fixer_round', storageScope: 'brain' });
    expect(result.ok).toBe(false);
  });

  it('rejects a lower reasoning tier unless the policy is custom', async () => {
    const strict = await build({}).route(ctx, {
      capability: 'fixer_round',
      storageScope: 'brain',
      reasoningTier: 'low',
    });
    expect(strict.ok).toBe(false);
    if (!strict.ok) {
      expect(strict.error.code).toBe('validation_failed');
    }
    const custom = await build({ routing: 'custom' }).route(ctx, {
      capability: 'fixer_round',
      storageScope: 'brain',
      reasoningTier: 'low',
    });
    expect(custom.ok).toBe(true);
  });

  it('keeps default routes for the single_family setting', async () => {
    const result = await build({ routing: 'single_family' }).route(ctx, {
      capability: 'fixer_round',
      storageScope: 'brain',
      reasoningTier: 'low',
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('validation_failed');
    }
  });

  it('rejects a policy that names an unknown capability', async () => {
    const service = build({ routing: 'custom', policy: { not_a_capability: 'opus_max' } });
    const result = await service.route(ctx, { capability: 'fixer_round', storageScope: 'brain' });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('validation_failed');
    }
  });

  it('explains every capability route', async () => {
    const result = await build({ families: [cloudA] }).explain(ctx);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(Object.keys(result.value.routes)).toHaveLength(TASK_CAPABILITIES.length);
    }
  });
});
