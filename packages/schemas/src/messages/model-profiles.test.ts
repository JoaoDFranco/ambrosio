// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';

import { MODEL_PROVIDERS, ModelJobProfile, ModelProfiles } from './model-profiles';

// The judge's illustrative modelClass `strong` maps to the canonical `deep-reasoner` class.
const exampleProfiles = {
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

describe('model-profiles', () => {
  it('accepts the example profiles with mapped judge model class', () => {
    expect(Value.Check(ModelProfiles, exampleProfiles)).toBe(true);
  });

  it('rejects restricted classifications and non-loopback local baseUrl', () => {
    expect(
      Value.Check(ModelProfiles, {
        ...exampleProfiles,
        dataPolicy: {
          ...exampleProfiles.dataPolicy,
          allowedClassifications: ['internal', 'restricted'],
        },
      }),
    ).toBe(false);
    expect(
      Value.Check(ModelProfiles, {
        ...exampleProfiles,
        providers: { local: { baseUrl: 'https://api.example.com/v1' } },
      }),
    ).toBe(false);
  });

  it('rejects provider decision and exports MODEL_PROVIDERS', () => {
    expect(
      Value.Check(ModelJobProfile, {
        provider: 'decision',
        model: 'jev',
      }),
    ).toBe(false);
    expect(MODEL_PROVIDERS).toEqual(['cursor', 'local', 'api']);
  });
});
