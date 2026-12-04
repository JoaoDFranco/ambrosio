// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';

import {
  LocalModelBakeoffResultSchema,
  LocalModelProfileSchema,
  LoraAdapterManifestSchema,
} from './local-models-schemas';

const HASH = `sha256:${'b'.repeat(64)}`;

const PROFILE = {
  id: 'profile-1',
  modelId: 'example-model-9b',
  family: { familyId: 'example-family', kind: 'open_weight', parameterBillions: 9 },
  runtime: 'ollama',
  locator: 'example-model:9b',
  weightsSha256: HASH,
  license: 'Apache-2.0',
  licenseApproved: true,
  parameterBillions: 9,
  contextTokens: 32768,
  quantization: 'q4',
  hardwareTier: 'gb_8_12',
  assignedTier: 'L2',
  jobs: ['summarise'],
  eligibleToClose: false,
} as const;

const MANIFEST = {
  id: 'adapter-1',
  baseModelId: 'example-model-9b',
  permittedJob: 'ste100-extractive-summary',
  osiLicense: 'Apache-2.0',
  adapterSha256: HASH,
  trainingSplitCutoffAt: '2026-01-01T00:00:00Z',
  provenanceHash: HASH,
  classification: 'confidential',
  registeredBy: 'human_owner',
  registeredAt: '2026-01-02T00:00:00Z',
} as const;

describe('local model schemas', () => {
  it('round-trips a profile and rejects extra properties', () => {
    expect(Value.Check(LocalModelProfileSchema, PROFILE)).toBe(true);
    expect(Value.Check(LocalModelProfileSchema, { ...PROFILE, apiKey: 'x' })).toBe(false);
  });

  it('rejects absolute paths, parent segments, backslashes and URLs in locators', () => {
    expect(Value.Check(LocalModelProfileSchema, { ...PROFILE, locator: '/models/x' })).toBe(false);
    expect(Value.Check(LocalModelProfileSchema, { ...PROFILE, locator: '../escape' })).toBe(false);
    expect(Value.Check(LocalModelProfileSchema, { ...PROFILE, locator: 'models\\x' })).toBe(false);
    expect(Value.Check(LocalModelProfileSchema, { ...PROFILE, locator: 'http://host/x' })).toBe(false);
  });

  it('rejects an unknown runtime or assigned tier', () => {
    expect(Value.Check(LocalModelProfileSchema, { ...PROFILE, runtime: 'remote-api' })).toBe(false);
    expect(Value.Check(LocalModelProfileSchema, { ...PROFILE, assignedTier: 'L3' })).toBe(false);
  });

  it('accepts a bake-off result and bounds owner precision', () => {
    const result = {
      profileId: 'profile-1',
      job: 'summarise',
      schemaAdherence: 0.99,
      citationFaithfulness: 0.95,
      p95LatencyMs: 800,
      peakRamGb: 7.5,
      ownerPrecisionPer100: 90,
      passed: true,
    };
    expect(Value.Check(LocalModelBakeoffResultSchema, result)).toBe(true);
    expect(
      Value.Check(LocalModelBakeoffResultSchema, { ...result, ownerPrecisionPer100: 101 }),
    ).toBe(false);
  });

  it('requires adapters to be confidential and human registered', () => {
    expect(Value.Check(LoraAdapterManifestSchema, MANIFEST)).toBe(true);
    expect(Value.Check(LoraAdapterManifestSchema, { ...MANIFEST, classification: 'public' })).toBe(
      false,
    );
    expect(Value.Check(LoraAdapterManifestSchema, { ...MANIFEST, registeredBy: 'improver' })).toBe(
      false,
    );
  });
});
