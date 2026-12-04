// SPDX-License-Identifier: Apache-2.0
import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import {
  InMemoryUnitOfWork,
  RecordingEventSink,
  StaticSettings,
  StaticToggles,
  newRecordingLogger,
} from '@ambrosio/app-kit/testing';
import { ok } from '@ambrosio/kernel';
import type { LocalModelProfile, LocalRuntime } from '@ambrosio/schemas';
import { describe, expect, it } from 'vitest';

import { LocalModelBakeoffService, OWNER_PRECISION_THRESHOLD } from './local-model-bakeoff-service';
import type { BakeoffCase, LocalGenerateResult } from './ports/local-models';
import {
  InMemoryLocalModelProfiles,
  ScriptedLocalProvider,
  StaticBakeoffFixtures,
  StaticOwnerPrecisionGate,
} from './testing/local-models-fakes';

const ctx: UseCaseContext = {
  actor: 'test',
  workspaceId: '22222222-2222-4222-8222-222222222222',
  requestId: '33333333-3333-4333-8333-333333333333',
};

const schema = {
  type: 'object',
  properties: { answer: { type: 'string' } },
  required: ['answer'],
};

function testCase(id: string, span: string): BakeoffCase {
  return {
    id,
    request: {
      profileId: 'p1',
      messages: [{ role: 'user', content: 'extract' }],
      maxTokens: 64,
      temperature: 0,
      storageScope: 'brain',
      classification: 'internal',
    },
    expectedSchema: schema,
    citedSpans: [span],
  };
}

function profile(runtime: LocalRuntime): LocalModelProfile {
  return {
    id: 'p1',
    modelId: 'm1',
    family: { familyId: 'open-x', kind: 'open_weight', parameterBillions: 8 },
    runtime,
    locator: 'models/m1',
    weightsSha256: `sha256:${'b'.repeat(64)}`,
    license: 'Apache-2.0',
    licenseApproved: true,
    parameterBillions: 8,
    contextTokens: 4096,
    quantization: 'q4',
    hardwareTier: 'gb_8_12',
    assignedTier: 'L2',
    jobs: ['extraction'],
    eligibleToClose: false,
  };
}

function good(content: string, latencyMs: number, ram: number | null = null) {
  return ok<LocalGenerateResult>({ content, latencyMs, peakRamBytes: ram });
}

function build(options: {
  precision: number | null;
  provider?: ScriptedLocalProvider;
  extraProviders?: readonly ScriptedLocalProvider[];
  toggles?: ConstructorParameters<typeof StaticToggles>[0];
  cases?: readonly BakeoffCase[];
}) {
  const deps: AppDeps = {
    clock: { now: () => new Date('2026-01-01T12:00:00.000Z') },
    ids: { next: () => '00000000-0000-4000-8000-000000000001' },
    uow: new InMemoryUnitOfWork(),
    events: new RecordingEventSink(),
    settings: new StaticSettings(),
    toggles: new StaticToggles({ 'models.local': 'on', ...options.toggles }),
    logger: newRecordingLogger(),
  };
  const provider = options.provider ?? new ScriptedLocalProvider('ollama');
  const profiles = new InMemoryLocalModelProfiles([profile('ollama')]);
  const gate = new StaticOwnerPrecisionGate(options.precision);
  const service = new LocalModelBakeoffService(deps, {
    providers: new Map<LocalRuntime, ScriptedLocalProvider>([
      ['ollama', provider],
      ...(options.extraProviders ?? []).map((extra): [LocalRuntime, ScriptedLocalProvider] => [
        extra.runtime,
        extra,
      ]),
    ]),
    profiles,
    fixtures: new StaticBakeoffFixtures({ job: options.cases ?? [testCase('c1', 'quoted text')] }),
    precision: gate,
  });
  return { service, provider, profiles, gate };
}

async function eligible(profiles: InMemoryLocalModelProfiles): Promise<boolean | undefined> {
  const listed = await profiles.list({ __brand: 'Tx' });
  return listed.ok ? listed.value[0]?.eligibleToClose : undefined;
}

describe('LocalModelBakeoffService', () => {
  it('computes schema adherence, citation faithfulness, nearest-rank p95 latency and peak memory from scripted outputs', async () => {
    const provider = new ScriptedLocalProvider('ollama');
    const cases = [
      testCase('a', 'alpha'),
      testCase('b', 'beta'),
      testCase('c', 'gamma'),
      testCase('d', 'delta'),
    ];
    provider.enqueue(good('{"answer":"alpha"}', 100, 1_073_741_824));
    provider.enqueue(good('{"answer":"beta"}', 300, 2_147_483_648));
    provider.enqueue(good('{"answer":"gamma"}', 200));
    provider.enqueue(good('not json delta', 400));
    const { service } = build({ precision: 100, provider, cases });
    const result = await service.run(ctx, { job: 'job', profileIds: ['p1'] });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const row = result.value[0];
    expect(row?.schemaAdherence).toBe(0.75);
    expect(row?.citationFaithfulness).toBe(1);
    expect(row?.p95LatencyMs).toBe(400);
    expect(row?.peakRamGb).toBe(2);
    expect(row?.passed).toBe(false);
  });

  it.each([null, OWNER_PRECISION_THRESHOLD - 1])(
    'keeps the profile ineligible when owner precision is %s',
    async (precision) => {
      const provider = new ScriptedLocalProvider('ollama', [good('{"answer":"quoted text"}', 50)]);
      const { service, profiles } = build({ precision, provider });
      const result = await service.run(ctx, { job: 'job', profileIds: ['p1'] });
      expect(result.ok && result.value[0]?.passed).toBe(false);
      expect(await eligible(profiles)).toBe(false);
    },
  );

  it('makes the profile eligible at the owner precision threshold and revokes it on a later failure', async () => {
    const provider = new ScriptedLocalProvider('ollama', [
      good('{"answer":"quoted text"}', 50),
      good('{"answer":"other"}', 50),
    ]);
    const { service, profiles } = build({ precision: OWNER_PRECISION_THRESHOLD, provider });
    const first = await service.run(ctx, { job: 'job', profileIds: ['p1'] });
    expect(first.ok && first.value[0]?.passed).toBe(true);
    expect(await eligible(profiles)).toBe(true);
    const second = await service.run(ctx, { job: 'job', profileIds: ['p1'] });
    expect(second.ok && second.value[0]?.passed).toBe(false);
    expect(await eligible(profiles)).toBe(false);
    expect(profiles.bakeoffs).toHaveLength(2);
  });

  it('returns unavailable for an unreachable provider on an external sidecar case and calls no other provider', async () => {
    const provider = new ScriptedLocalProvider('ollama');
    provider.reachable = false;
    const other = new ScriptedLocalProvider('mlx-lm', [good('{"answer":"quoted text"}', 10)]);
    const sidecarCase: BakeoffCase = {
      ...testCase('c1', 'quoted text'),
      request: { ...testCase('c1', 'quoted text').request, storageScope: 'external_sidecar' },
    };
    const { service, profiles } = build({
      precision: 100,
      provider,
      extraProviders: [other],
      cases: [sidecarCase],
    });
    const result = await service.run(ctx, { job: 'job', profileIds: ['p1'] });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('unavailable');
      expect(result.error.details).toEqual({ reason: 'provider_unreachable', runtime: 'ollama' });
    }
    expect(provider.requests).toHaveLength(0);
    expect(other.requests).toHaveLength(0);
    expect(profiles.bakeoffs).toHaveLength(0);
  });

  it('reports no peak memory when the runtime reports none', async () => {
    const provider = new ScriptedLocalProvider('ollama', [good('{"answer":"quoted text"}', 50)]);
    const { service } = build({ precision: 100, provider });
    const result = await service.run(ctx, { job: 'job', profileIds: ['p1'] });
    expect(result.ok && result.value[0]?.peakRamGb).toBeNull();
  });

  it('counts an output with an undeclared property as non-adherent when additionalProperties is false', async () => {
    const strict: BakeoffCase = {
      ...testCase('c1', 'quoted text'),
      expectedSchema: { ...schema, additionalProperties: false },
    };
    const provider = new ScriptedLocalProvider('ollama', [
      good('{"answer":"quoted text","extra":1}', 50),
    ]);
    const { service } = build({ precision: 100, provider, cases: [strict] });
    const result = await service.run(ctx, { job: 'job', profileIds: ['p1'] });
    expect(result.ok && result.value[0]?.schemaAdherence).toBe(0);
  });

  it('fails with unsupported when a fixture schema uses a keyword the checker cannot enforce', async () => {
    const odd: BakeoffCase = {
      ...testCase('c1', 'quoted text'),
      expectedSchema: { type: 'object', properties: { answer: { type: 'string', pattern: '^a' } } },
    };
    const provider = new ScriptedLocalProvider('ollama', [good('{"answer":"quoted text"}', 50)]);
    const { service } = build({ precision: 100, provider, cases: [odd] });
    const result = await service.run(ctx, { job: 'job', profileIds: ['p1'] });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('unsupported');
    }
    expect(provider.requests).toHaveLength(0);
  });

  it('does not stamp a verification time when the bake-off fails', async () => {
    const provider = new ScriptedLocalProvider('ollama', [good('{"answer":"other"}', 50)]);
    const { service, profiles } = build({ precision: 100, provider });
    await service.run(ctx, { job: 'job', profileIds: ['p1'] });
    const listed = await profiles.list({ __brand: 'Tx' });
    expect(listed.ok && listed.value[0]?.verifiedAt).toBeUndefined();
  });

  it('returns unsupported when no provider handles the runtime', async () => {
    const { service } = build({ precision: 100 });
    const lonely = new LocalModelBakeoffService(
      {
        clock: { now: () => new Date('2026-01-01T12:00:00.000Z') },
        ids: { next: () => 'id' },
        uow: new InMemoryUnitOfWork(),
        events: new RecordingEventSink(),
        settings: new StaticSettings(),
        toggles: new StaticToggles({ 'models.local': 'on' }),
        logger: newRecordingLogger(),
      },
      {
        providers: new Map(),
        profiles: new InMemoryLocalModelProfiles([profile('ollama')]),
        fixtures: new StaticBakeoffFixtures({}),
        precision: new StaticOwnerPrecisionGate(100),
      },
    );
    const result = await lonely.run(ctx, { job: 'job', profileIds: ['p1'] });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('unsupported');
    }
    expect(service).toBeDefined();
  });

  it('returns toggle_off when local models are switched off', async () => {
    const { service } = build({ precision: 100, toggles: { 'models.local': 'off' } });
    const result = await service.run(ctx, { job: 'job', profileIds: ['p1'] });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('toggle_off');
    }
  });

  it('recommends catalogue entries that fit the available memory', () => {
    const { service } = build({ precision: null });
    const result = service.recommend(ctx, { memoryGb: 4 });
    expect(result.ok && result.value.every((entry) => entry.tier === 'le_4gb')).toBe(true);
  });
});
