// SPDX-License-Identifier: Apache-2.0
import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import {
  InMemoryUnitOfWork,
  RecordingEventSink,
  StaticSettings,
  StaticToggles,
  newRecordingLogger,
} from '@ambrosio/app-kit/testing';
import type { LocalModelProfile, LoraAdapterManifest } from '@ambrosio/schemas';
import { describe, expect, it } from 'vitest';

import {
  LoraRegistryService,
  type ChronologicalBakeoffInput,
  type LoraRegistrationInput,
} from './lora-registry-service';
import {
  InMemoryLocalModelProfiles,
  InMemoryLoraAdapters,
  StaticOwnerDecisionCounter,
} from './testing/local-models-fakes';

const human: UseCaseContext = {
  actor: 'owner',
  workspaceId: '22222222-2222-4222-8222-222222222222',
  requestId: '33333333-3333-4333-8333-333333333333',
};

const manifest: LoraAdapterManifest = {
  id: 'adapter-1',
  baseModelId: 'm1',
  permittedJob: 'claim-triplet-extraction',
  osiLicense: 'Apache-2.0',
  adapterSha256: `sha256:${'c'.repeat(64)}`,
  trainingSplitCutoffAt: '2026-01-01T00:00:00.000Z',
  provenanceHash: `sha256:${'d'.repeat(64)}`,
  classification: 'confidential',
  registeredBy: 'human_owner',
  registeredAt: '2026-01-02T00:00:00.000Z',
};

const registration: LoraRegistrationInput = {
  job: 'claim-triplet-extraction',
  datasetKind: 'mechanical_labels',
  license: 'Apache-2.0',
  manifest,
};

const bakeoff: ChronologicalBakeoffInput = {
  cutoffAt: '2026-01-01T00:00:00.000Z',
  trainingTimestamps: ['2025-12-01T00:00:00.000Z'],
  heldOutTimestamps: ['2026-01-05T00:00:00.000Z'],
  base: { precision: 0.8, f1: 0.8, hallucinatedQuotes: 2, p95LatencyMs: 100 },
  adapted: { precision: 0.9, f1: 0.9, hallucinatedQuotes: 1, p95LatencyMs: 100 },
  latencyBudgetMs: 500,
};

const baseProfile: LocalModelProfile = {
  id: 'm1',
  modelId: 'example-model-9b',
  family: { familyId: 'example-family', kind: 'open_weight', parameterBillions: 9 },
  runtime: 'ollama',
  locator: 'example-model:9b',
  weightsSha256: `sha256:${'b'.repeat(64)}`,
  license: 'Apache-2.0',
  licenseApproved: true,
  parameterBillions: 9,
  contextTokens: 32768,
  quantization: 'q4',
  hardwareTier: 'gb_8_12',
  assignedTier: 'L2',
  jobs: ['claim-triplet-extraction'],
  eligibleToClose: false,
};

function build(options: {
  baseProfiles?: readonly LocalModelProfile[];
  decisions?: number;
  toggles?: ConstructorParameters<typeof StaticToggles>[0];
}) {
  let next = 0;
  const deps: AppDeps = {
    clock: { now: () => new Date('2026-01-02T00:00:00.000Z') },
    ids: { next: () => `adapter-row-${(next += 1)}` },
    uow: new InMemoryUnitOfWork(),
    events: new RecordingEventSink(),
    settings: new StaticSettings(),
    toggles: new StaticToggles({
      'models.local': 'on',
      'models.finetune': 'on',
      ...options.toggles,
    }),
    logger: newRecordingLogger(),
  };
  const adapters = new InMemoryLoraAdapters();
  const service = new LoraRegistryService(deps, {
    adapters,
    decisions: new StaticOwnerDecisionCounter(options.decisions ?? 300),
    profiles: new InMemoryLocalModelProfiles(options.baseProfiles ?? [baseProfile]),
  });
  return { service, adapters };
}

function code(result: { ok: boolean; error?: { code: string } }): string | undefined {
  return result.ok ? undefined : result.error?.code;
}

describe('LoraRegistryService', () => {
  it.each(['writer', 'reviewer', 'judge', 'qa-knowledge'])(
    'rejects an adapter for the %s role',
    async (role) => {
      const result = await build({}).service.register(human, { ...registration, role });
      expect(code(result)).toBe('invariant_violated');
    },
  );

  it.each(['domain_facts', 'unit_statement_qa'] as const)(
    'rejects a %s dataset',
    async (datasetKind) => {
      const result = await build({}).service.register(human, { ...registration, datasetKind });
      expect(code(result)).toBe('invariant_violated');
    },
  );

  it('rejects registration with 299 owner decisions', async () => {
    const result = await build({ decisions: 299 }).service.register(human, registration);
    expect(code(result)).toBe('precondition_failed');
  });

  it('blocks fine-tuning when local models are off', async () => {
    const result = await build({ toggles: { 'models.local': 'off' } }).service.register(
      human,
      registration,
    );
    expect(code(result)).toBe('precondition_failed');
  });

  it.each([
    'run:abc',
    'job.worker',
    'job:worker',
    'improver',
    'system',
    'agent',
    '',
    '  ',
    'someone',
  ])('refuses registration by the %s actor', async (actor) => {
    const result = await build({}).service.register({ ...human, actor }, registration);
    expect(code(result)).toBe('forbidden');
  });

  it.each(['owner', 'human:test.user'])('accepts registration by the %s actor', async (actor) => {
    const result = await build({}).service.register({ ...human, actor }, registration);
    expect(result.ok).toBe(true);
  });

  it('rejects registration when the base model profile is unknown', async () => {
    const result = await build({ baseProfiles: [] }).service.register(human, registration);
    expect(code(result)).toBe('not_found');
  });

  it('rejects registration when the stored base model licence is not approved', async () => {
    const result = await build({
      baseProfiles: [{ ...baseProfile, license: 'Proprietary-EULA' }],
    }).service.register(human, {
      ...registration,
      manifest: { ...manifest, osiLicense: 'Proprietary-EULA' },
    });
    expect(code(result)).toBe('validation_failed');
  });

  it('rejects registration when the manifest licence differs from the base model licence', async () => {
    const result = await build({
      baseProfiles: [{ ...baseProfile, license: 'MIT' }],
    }).service.register(human, registration);
    expect(code(result)).toBe('validation_failed');
  });

  it('stores a registered adapter as confidential and inactive', async () => {
    const { service, adapters } = build({});
    const registered = await service.register(human, registration);
    expect(registered.ok).toBe(true);
    if (!registered.ok) return;
    const row = await adapters.get({ __brand: 'Tx' }, registered.value.adapterId);
    expect(row.ok && row.value?.classification).toBe('confidential');
    expect(row.ok && row.value?.active).toBe(false);
  });

  it('activates an adapter that beats the base model on later data and deactivates it again', async () => {
    const { service, adapters } = build({});
    const registered = await service.register(human, registration);
    if (!registered.ok) throw new Error('registration failed');
    const id = registered.value.adapterId;
    expect((await service.activate(human, id, bakeoff)).ok).toBe(true);
    const active = await adapters.get({ __brand: 'Tx' }, id);
    expect(active.ok && active.value?.active).toBe(true);
    expect((await service.deactivate(human, id)).ok).toBe(true);
    const inactive = await adapters.get({ __brand: 'Tx' }, id);
    expect(inactive.ok && inactive.value?.active).toBe(false);
  });

  it('rejects activation when training data leaks past the cutoff', async () => {
    const { service } = build({});
    const registered = await service.register(human, registration);
    if (!registered.ok) throw new Error('registration failed');
    const result = await service.activate(human, registered.value.adapterId, {
      ...bakeoff,
      trainingTimestamps: ['2026-01-03T00:00:00.000Z'],
    });
    expect(code(result)).toBe('validation_failed');
  });

  it('rejects activation when the adapter does not beat the base model', async () => {
    const { service } = build({});
    const registered = await service.register(human, registration);
    if (!registered.ok) throw new Error('registration failed');
    const result = await service.activate(human, registered.value.adapterId, {
      ...bakeoff,
      adapted: bakeoff.base,
    });
    expect(code(result)).toBe('validation_failed');
  });

  it('exports the manifest locally and blocks federated and external export', async () => {
    const { service } = build({});
    const registered = await service.register(human, registration);
    if (!registered.ok) throw new Error('registration failed');
    const id = registered.value.adapterId;
    expect((await service.exportManifest(human, id, 'local')).ok).toBe(true);
    expect(code(await service.exportManifest(human, id, 'federated'))).toBe('forbidden');
    expect(code(await service.exportManifest(human, id, 'external'))).toBe('forbidden');
  });

  it('returns not_found for an unknown adapter', async () => {
    const result = await build({}).service.activate(human, 'missing', bakeoff);
    expect(code(result)).toBe('not_found');
  });
});
