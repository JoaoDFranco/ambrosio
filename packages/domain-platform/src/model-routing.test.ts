// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import type { ModelProfiles } from '@ambrosio/schemas';

import {
  routeModelCall,
  type PackModelClassMapping,
  type RoutingContext,
  type RouteRequest,
} from './model-routing';

const exampleProfiles: ModelProfiles = {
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

const mapping: PackModelClassMapping = {
  'fast-coder': { model: 'Composer 2.5', thinkingLevel: 'medium' },
  'deep-reasoner': { model: 'Opus 4.8', thinkingLevel: 'high' },
};

function baseContext(overrides: Partial<RoutingContext> = {}): RoutingContext {
  return {
    profiles: exampleProfiles,
    modelClassMapping: mapping,
    toggles: {
      modelsLocal: false,
      modelsApi: false,
      allowedHarnesses: ['cursor', 'claude-code'],
      brainEmbeddingsEnabled: false,
      retrievalRerank: false,
    },
    evalResults: {},
    cursorAvailable: true,
    apiApproved: false,
    ...overrides,
  };
}

describe('interactive lane routing', () => {
  it('routes interactive requests to Cursor even when local and API model toggles are on', () => {
    const request: RouteRequest = {
      lane: 'interactive',
      jobType: 'summary',
      modelClass: 'fast-coder',
      classification: 'internal',
      containsCode: false,
    };
    const result = routeModelCall(
      request,
      baseContext({ toggles: { ...baseContext().toggles, modelsLocal: true, modelsApi: true } }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.provider).toBe('cursor');
    expect(result.value.model).toBe('Composer 2.5');
    expect(result.value.thinkingLevel).toBe('medium');
  });
});

describe('allowed harnesses', () => {
  const withoutCursor = (): RoutingContext => {
    const base = baseContext();
    return { ...base, toggles: { ...base.toggles, allowedHarnesses: ['claude-code', 'codex'] } };
  };

  it('refuses interactive routing as forbidden when cursor is not an allowed harness', () => {
    const result = routeModelCall(
      {
        lane: 'interactive',
        jobType: 'summary',
        modelClass: 'fast-coder',
        classification: 'internal',
        containsCode: false,
      },
      withoutCursor(),
    );
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('forbidden');
  });

  it('refuses the background Cursor fallback as forbidden when cursor is not an allowed harness', () => {
    const result = routeModelCall(
      {
        lane: 'background',
        jobType: 'extraction',
        classification: 'internal',
        containsCode: false,
      },
      withoutCursor(),
    );
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('forbidden');
  });

  it('still routes a passing local profile when cursor is not an allowed harness', () => {
    const base = withoutCursor();
    const result = routeModelCall(
      {
        lane: 'background',
        jobType: 'extraction',
        classification: 'internal',
        containsCode: false,
      },
      {
        ...base,
        toggles: { ...base.toggles, modelsLocal: true },
        evalResults: { 'extraction:local': { passed: true } },
      },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.provider).toBe('local');
  });
});

describe('background extraction routing', () => {
  it('routes to the cheapest passing local profile when models.local is on', () => {
    const request: RouteRequest = {
      lane: 'background',
      jobType: 'extraction',
      classification: 'internal',
      containsCode: false,
    };
    const result = routeModelCall(
      request,
      baseContext({
        toggles: { ...baseContext().toggles, modelsLocal: true },
        evalResults: { 'extraction:local': { passed: true } },
      }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.provider).toBe('local');
    expect(result.value.model).toBe('mid-local-model');
  });

  it('routes to Cursor with a recorded refusal when models.local is off', () => {
    const request: RouteRequest = {
      lane: 'background',
      jobType: 'extraction',
      classification: 'internal',
      containsCode: false,
    };
    const result = routeModelCall(request, baseContext());
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.provider).toBe('cursor');
    expect(result.value.fallbackFrom).toBe(true);
    expect(
      result.value.refusals?.some((r) => r.provider === 'local' && r.reason === 'toggle_off'),
    ).toBe(true);
  });

  it('marks Cursor fallback when local evaluation fails without recording refusals', () => {
    const request: RouteRequest = {
      lane: 'background',
      jobType: 'extraction',
      classification: 'internal',
      containsCode: false,
    };
    const result = routeModelCall(
      request,
      baseContext({
        toggles: { ...baseContext().toggles, modelsLocal: true },
        evalResults: { 'extraction:local': { passed: false } },
      }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.provider).toBe('cursor');
    expect(result.value.fallbackFrom).toBe(true);
    expect(result.value.refusals).toEqual([]);
  });
});

describe('fail-closed routing', () => {
  it('returns unavailable when Cursor is not available on the interactive lane', () => {
    const request: RouteRequest = {
      lane: 'interactive',
      jobType: 'summary',
      modelClass: 'fast-coder',
      classification: 'internal',
      containsCode: false,
    };
    const result = routeModelCall(request, baseContext({ cursorAvailable: false }));
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('unavailable');
  });

  it('returns unavailable when background work must fall back to Cursor but Cursor is down', () => {
    const request: RouteRequest = {
      lane: 'background',
      jobType: 'extraction',
      classification: 'internal',
      containsCode: false,
    };
    const result = routeModelCall(
      request,
      baseContext({
        cursorAvailable: false,
        toggles: { ...baseContext().toggles, modelsLocal: false },
      }),
    );
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('unavailable');
  });

  it('returns not_found for an unknown background job type', () => {
    const request: RouteRequest = {
      lane: 'background',
      jobType: 'unknown-job',
      classification: 'internal',
      containsCode: false,
    };
    const result = routeModelCall(request, baseContext());
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('not_found');
  });

  it('returns not_found when interactive routing lacks a model class', () => {
    const request: RouteRequest = {
      lane: 'interactive',
      jobType: 'summary',
      classification: 'internal',
      containsCode: false,
    };
    const result = routeModelCall(request, baseContext());
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('not_found');
  });

  it('returns toggle_off when the embedding job profile is disabled', () => {
    const request: RouteRequest = {
      lane: 'background',
      jobType: 'embedding',
      classification: 'internal',
      containsCode: false,
    };
    const result = routeModelCall(
      request,
      baseContext({
        toggles: { ...baseContext().toggles, modelsLocal: true, brainEmbeddingsEnabled: true },
      }),
    );
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('toggle_off');
  });

  it('forbids interactive routing for neverSend classifications before checking Cursor availability', () => {
    const request: RouteRequest = {
      lane: 'interactive',
      jobType: 'summary',
      modelClass: 'fast-coder',
      classification: 'customer-data',
      containsCode: false,
    };
    const result = routeModelCall(request, baseContext({ cursorAvailable: false }));
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('forbidden');
  });

  it('routes a cursor-only job profile directly without marking a fallback', () => {
    const profiles: ModelProfiles = {
      ...exampleProfiles,
      jobs: {
        ...exampleProfiles.jobs,
        summary: { provider: 'cursor', modelClass: 'fast-coder', fallback: 'cursor' },
      },
    };
    const request: RouteRequest = {
      lane: 'background',
      jobType: 'summary',
      classification: 'internal',
      containsCode: false,
    };
    const result = routeModelCall(request, baseContext({ profiles }));
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.provider).toBe('cursor');
    expect(result.value.modelClass).toBe('fast-coder');
    expect(result.value.fallbackFrom).toBeUndefined();
  });
});

describe('restricted content and data policy', () => {
  it('forbids restricted classifications for every provider', () => {
    const request: RouteRequest = {
      lane: 'background',
      jobType: 'extraction',
      classification: 'restricted',
      containsCode: false,
    };
    const result = routeModelCall(
      request,
      baseContext({ toggles: { ...baseContext().toggles, modelsLocal: true } }),
    );
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('forbidden');
  });

  it('refuses background local routing when allowCode is false and the payload contains code', () => {
    const profiles: ModelProfiles = {
      ...exampleProfiles,
      dataPolicy: { ...exampleProfiles.dataPolicy, allowCode: false },
    };
    const request: RouteRequest = {
      lane: 'background',
      jobType: 'extraction',
      classification: 'internal',
      containsCode: true,
    };
    const result = routeModelCall(
      request,
      baseContext({
        profiles,
        toggles: { ...baseContext().toggles, modelsLocal: true },
        evalResults: { 'extraction:local': { passed: true } },
      }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.provider).toBe('cursor');
    expect(
      result.value.refusals?.some((r) => r.provider === 'local' && r.reason === 'data_policy'),
    ).toBe(true);
  });
});

describe('embedding and reranking jobs', () => {
  it('never falls back to Cursor and returns toggle_off when models.local is off', () => {
    const profiles: ModelProfiles = {
      ...exampleProfiles,
      jobs: {
        ...exampleProfiles.jobs,
        embedding: { provider: 'local', model: 'local-embedding-model', enabled: true },
      },
    };
    const request: RouteRequest = {
      lane: 'background',
      jobType: 'embedding',
      classification: 'internal',
      containsCode: false,
    };
    const result = routeModelCall(
      request,
      baseContext({
        profiles,
        toggles: { ...baseContext().toggles, modelsLocal: false, brainEmbeddingsEnabled: true },
        evalResults: { 'embedding:local': { passed: true } },
      }),
    );
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('toggle_off');
  });

  it('returns toggle_off when models.local is on but brain.embeddings.enabled is off', () => {
    const profiles: ModelProfiles = {
      ...exampleProfiles,
      jobs: {
        ...exampleProfiles.jobs,
        embedding: { provider: 'local', model: 'local-embedding-model', enabled: true },
      },
    };
    const request: RouteRequest = {
      lane: 'background',
      jobType: 'embedding',
      classification: 'internal',
      containsCode: false,
    };
    const result = routeModelCall(
      request,
      baseContext({
        profiles,
        toggles: { ...baseContext().toggles, modelsLocal: true, brainEmbeddingsEnabled: false },
        evalResults: { 'embedding:local': { passed: true } },
      }),
    );
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('toggle_off');
    expect(result.error.details?.['toggle']).toBe('brain.embeddings.enabled');
  });

  it('returns toggle_off when retrieval rerank is disabled for reranking jobs', () => {
    const profiles: ModelProfiles = {
      ...exampleProfiles,
      jobs: {
        ...exampleProfiles.jobs,
        reranking: { provider: 'local', model: 'local-rerank-model', enabled: true },
      },
    };
    const request: RouteRequest = {
      lane: 'background',
      jobType: 'reranking',
      classification: 'internal',
      containsCode: false,
    };
    const result = routeModelCall(
      request,
      baseContext({
        profiles,
        toggles: { ...baseContext().toggles, modelsLocal: true, retrievalRerank: false },
        evalResults: { 'reranking:local': { passed: true } },
      }),
    );
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('toggle_off');
    expect(result.error.details?.['toggle']).toBe('retrieval.rerank');
  });

  it('does not offer an api candidate for embedding jobs configured with an api provider', () => {
    const profiles: ModelProfiles = {
      ...exampleProfiles,
      jobs: {
        ...exampleProfiles.jobs,
        embedding: { provider: 'api', model: 'hosted-embed', enabled: true },
      },
      providers: {
        ...exampleProfiles.providers,
        api: { enabled: true, approvedProviderRequired: false },
      },
    };
    const request: RouteRequest = {
      lane: 'background',
      jobType: 'embedding',
      classification: 'internal',
      containsCode: false,
    };
    const result = routeModelCall(
      request,
      baseContext({
        profiles,
        toggles: {
          ...baseContext().toggles,
          modelsLocal: true,
          modelsApi: true,
          brainEmbeddingsEnabled: true,
        },
        evalResults: { 'embedding:api': { passed: true } },
      }),
    );
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('unavailable');
  });
});

describe('judge background routing', () => {
  it('routes judge work to Cursor without marking a fallback', () => {
    const request: RouteRequest = {
      lane: 'background',
      jobType: 'judge',
      classification: 'internal',
      containsCode: false,
    };
    const result = routeModelCall(request, baseContext());
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.provider).toBe('cursor');
    expect(result.value.modelClass).toBe('deep-reasoner');
    expect(result.value.fallbackFrom).toBeUndefined();
  });
});

describe('api provider routing', () => {
  it('routes to the api profile when models.api is on and the provider is approved', () => {
    const profiles: ModelProfiles = {
      ...exampleProfiles,
      jobs: {
        ...exampleProfiles.jobs,
        summary: {
          provider: 'api',
          model: 'hosted-summary',
          fallback: 'cursor',
        },
      },
      providers: {
        ...exampleProfiles.providers,
        api: { enabled: true, approvedProviderRequired: true },
      },
    };
    const request: RouteRequest = {
      lane: 'background',
      jobType: 'summary',
      classification: 'internal',
      containsCode: false,
    };
    const result = routeModelCall(
      request,
      baseContext({
        profiles,
        toggles: { ...baseContext().toggles, modelsApi: true },
        apiApproved: true,
        evalResults: { 'summary:api': { passed: true } },
      }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.provider).toBe('api');
    expect(result.value.model).toBe('hosted-summary');
  });

  it('falls back to Cursor with not_approved recorded when approval is required', () => {
    const profiles: ModelProfiles = {
      ...exampleProfiles,
      jobs: {
        ...exampleProfiles.jobs,
        summary: {
          provider: 'api',
          model: 'hosted-summary',
          fallback: 'cursor',
          modelClass: 'fast-coder',
        },
      },
      providers: {
        ...exampleProfiles.providers,
        api: { enabled: true, approvedProviderRequired: true },
      },
    };
    const request: RouteRequest = {
      lane: 'background',
      jobType: 'summary',
      classification: 'internal',
      containsCode: false,
    };
    const result = routeModelCall(
      request,
      baseContext({
        profiles,
        toggles: { ...baseContext().toggles, modelsApi: true },
        apiApproved: false,
        evalResults: { 'summary:api': { passed: true } },
      }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.provider).toBe('cursor');
    expect(result.value.fallbackFrom).toBe(true);
    expect(
      result.value.refusals?.some((r) => r.provider === 'api' && r.reason === 'not_approved'),
    ).toBe(true);
  });
});

describe('decision job cascade', () => {
  it('uses the decision profile model and carries refusals from gated cheaper steps', () => {
    const request: RouteRequest = {
      lane: 'background',
      jobType: 'decision',
      classification: 'internal',
      containsCode: false,
    };
    const result = routeModelCall(
      request,
      baseContext({
        toggles: { ...baseContext().toggles, modelsLocal: false, modelsApi: true },
        evalResults: {
          'decision:filter': { passed: true },
          'decision:decision': { passed: true },
        },
        profiles: {
          ...exampleProfiles,
          jobs: {
            ...exampleProfiles.jobs,
            decision: {
              provider: 'api',
              model: 'hosted-decision-model',
              fallback: 'cursor',
            },
          },
          providers: {
            ...exampleProfiles.providers,
            api: { enabled: true, approvedProviderRequired: false },
          },
        },
        apiApproved: true,
      }),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.provider).toBe('decision');
    expect(result.value.model).toBe('hosted-decision-model');
    expect(
      result.value.refusals?.some((r) => r.provider === 'local' && r.reason === 'toggle_off'),
    ).toBe(true);
  });
});
