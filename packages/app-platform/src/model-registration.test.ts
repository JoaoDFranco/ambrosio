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
import { describe, expect, it } from 'vitest';

import { ModelRegistrationService, type RegisterModelInput } from './model-registration';
import { InMemoryModelRegistrations } from './testing/gateway-fakes';

const WORKSPACE = '22222222-2222-4222-8222-222222222222';
const REQUEST = '33333333-3333-4333-8333-333333333333';
const ctx: UseCaseContext = { actor: 'test', workspaceId: WORKSPACE, requestId: REQUEST };
const SHA = `sha256:${'a'.repeat(64)}`;

const common = {
  baseModel: 'qwen3',
  licence: 'Apache-2.0',
  family: { familyId: 'qwen', kind: 'open_weight' as const, parameterBillions: 9 },
  hardwareTier: 'gb_8_12' as const,
  assignedTier: 'L2' as const,
  trainingDataProvenance: {
    source: 'accepted-proposals-export',
    classification: 'confidential' as const,
  },
};

function buildDeps(toggles: StaticToggles = new StaticToggles()): AppDeps {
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

function build(toggles?: StaticToggles): {
  service: ModelRegistrationService;
  registrations: InMemoryModelRegistrations;
} {
  const registrations = new InMemoryModelRegistrations();
  const service = new ModelRegistrationService(buildDeps(toggles), {
    registrations,
    proposals: { loadByIds: () => Promise.resolve(ok([])) },
    exports: { write: () => Promise.resolve(ok(undefined)) },
    approvals: {
      consume: () =>
        Promise.resolve(
          ok({
            approvalId: 'x',
            payloadHash: 'sha256:000',
            consumedAt: '2026-01-01T12:00:00.000Z',
          }),
        ),
    },
  });
  return { service, registrations };
}

function gguf(
  overrides: Partial<Extract<RegisterModelInput, { kind: 'gguf' }>> = {},
): RegisterModelInput {
  return { ...common, kind: 'gguf', path: 'qwen/custom.gguf', weightsSha256: SHA, ...overrides };
}

describe('ModelRegistrationService register', () => {
  it('persists locator, digest, family, tiers, licence and provenance for Ollama, GGUF and MLX inputs', async () => {
    const { service, registrations } = build();
    for (const input of [
      { ...common, kind: 'ollama' as const, tag: 'my-model:latest', adapter: 'lora-1' },
      gguf(),
      { ...common, licence: 'MIT', kind: 'mlx' as const, path: 'custom-mlx', weightsSha256: SHA },
    ]) {
      const registered = await service.register(ctx, input);
      expect(registered.ok).toBe(true);
    }

    expect(registrations.rows).toHaveLength(3);
    expect(registrations.rows.every((row) => row.classification === 'confidential')).toBe(true);
    expect(registrations.rows.every((row) => row.licenseApproved)).toBe(true);
    expect(registrations.rows.map((row) => row.locator)).toEqual([
      'my-model:latest',
      'qwen/custom.gguf',
      'custom-mlx',
    ]);
    expect(registrations.rows.map((row) => row.weightsSha256)).toEqual([null, SHA, SHA]);
    expect(registrations.rows[0]?.adapter).toBe('lora-1');
    expect(registrations.rows[1]?.assignedTier).toBe('L2');
    expect(registrations.rows[1]?.hardwareTier).toBe('gb_8_12');
    expect(registrations.rows[1]?.trainingDataProvenance.source).toBe('accepted-proposals-export');
  });

  it('rejects an absolute path or a URL locator for weights files', async () => {
    const { service, registrations } = build();
    for (const path of [
      '/models/custom.gguf',
      'https://example.test/m.gguf',
      '../escape.gguf',
      'C:\\m.gguf',
    ]) {
      const result = await service.register(ctx, gguf({ path }));
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe('validation_failed');
      }
    }
    expect(registrations.rows).toHaveLength(0);
  });

  it('rejects a licence that is not on the approved list', async () => {
    const { service, registrations } = build();
    const result = await service.register(ctx, gguf({ licence: 'Proprietary-EULA' }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('validation_failed');
    }
    expect(registrations.rows).toHaveLength(0);
  });

  it('rejects a malformed weights digest', async () => {
    const { service, registrations } = build();
    const result = await service.register(ctx, gguf({ weightsSha256: 'sha256:short' }));
    expect(result.ok).toBe(false);
    expect(registrations.rows).toHaveLength(0);
  });

  it('returns toggle_off when models.local is off', async () => {
    const { service, registrations } = build(new StaticToggles({ 'models.local': 'off' }));
    const result = await service.register(ctx, gguf());
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('toggle_off');
    }
    expect(registrations.rows).toHaveLength(0);
  });

  it('rejects invalid provenance without persisting a registration row', async () => {
    const { service, registrations } = build();
    const result = await service.register(ctx, {
      ...common,
      kind: 'ollama',
      tag: 'bad',
      trainingDataProvenance: { source: '', classification: 'internal' },
    });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('validation_failed');
    expect(registrations.rows).toHaveLength(0);
  });

  it('rejects a missing licence without persisting a registration row', async () => {
    const { service, registrations } = build();
    const result = await service.register(ctx, {
      ...common,
      kind: 'ollama',
      tag: 'my-model',
      licence: '   ',
    });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('validation_failed');
    expect(registrations.rows).toHaveLength(0);
  });

  it('rejects a missing base model without persisting a registration row', async () => {
    const { service, registrations } = build();
    const result = await service.register(ctx, gguf({ baseModel: '  ' }));
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('validation_failed');
    expect(registrations.rows).toHaveLength(0);
  });
});
