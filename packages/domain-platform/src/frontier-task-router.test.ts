// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import type { ModelFamilyRef } from '@ambrosio/schemas';

import {
  DEFAULT_CAPABILITY_ROUTES,
  SINGLE_FAMILY_FALLBACK_BANNER,
  TASK_CAPABILITIES,
  routeFrontierTask,
  selectCrossFamilyCritic,
  type AvailableModel,
  type RouterContext,
} from './frontier-task-router';

const GEMINI: ModelFamilyRef = { familyId: 'google-gemini', kind: 'frontier_cloud' };
const CLAUDE: ModelFamilyRef = { familyId: 'anthropic-claude', kind: 'frontier_cloud' };
const QWEN_32: ModelFamilyRef = { familyId: 'qwen', kind: 'open_weight', parameterBillions: 32 };
const GEMMA_9: ModelFamilyRef = { familyId: 'gemma', kind: 'open_weight', parameterBillions: 9 };
const LLAMA_8: ModelFamilyRef = { familyId: 'llama', kind: 'open_weight', parameterBillions: 8 };

const CARBON: AvailableModel = { role: 'carbon_max', family: GEMINI, verified: true };
const OPUS: AvailableModel = { role: 'opus_max', family: CLAUDE, verified: true };
const L2_QWEN: AvailableModel = { role: 'local_l2', family: QWEN_32, verified: true };
const L2_GEMMA: AvailableModel = { role: 'local_l2', family: GEMMA_9, verified: true };
const L1_LLAMA: AvailableModel = { role: 'local_l1', family: LLAMA_8, verified: true };

function context(
  available: readonly AvailableModel[],
  over: Partial<RouterContext> = {},
): RouterContext {
  return {
    routingPolicy: 'benchmark_max',
    available,
    airgapped: false,
    externalSidecar: false,
    ...over,
  };
}

describe('routeFrontierTask', () => {
  it('routes every capability to its default frontier role at max reasoning', () => {
    const ctx = context([CARBON, OPUS]);
    for (const capability of TASK_CAPABILITIES) {
      const result = routeFrontierTask(capability, ctx);
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.value.role).toBe(DEFAULT_CAPABILITY_ROUTES[capability]);
        expect(result.value.reasoningTier).toBe('max');
        expect(result.value.tier).toBe('L3');
      }
    }
  });

  it('rejects a sub-max frontier request under the benchmark policy', () => {
    const result = routeFrontierTask('rubber_duck', context([CARBON, OPUS]), {
      reasoningTier: 'medium',
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('validation_failed');
      expect(result.error.details?.['reason']).toBe('sub_max_frontier');
    }
  });

  it('honours custom routes and still routes a lower tier under the custom policy', () => {
    const ctx = context([CARBON, OPUS, L2_QWEN], {
      routingPolicy: 'custom',
      customRoutes: { rubber_duck: 'local_l2' },
    });
    const local = routeFrontierTask('rubber_duck', ctx, { reasoningTier: 'low' });
    expect(local.ok && local.value.role).toBe('local_l2');
    const frontier = routeFrontierTask('fixer_round', ctx, { reasoningTier: 'low' });
    expect(frontier.ok).toBe(true);
  });

  it('falls back to the other frontier role and then to a verified local model', () => {
    const onlyOpus = routeFrontierTask('repo_bootstrap', context([OPUS]));
    expect(onlyOpus.ok && onlyOpus.value.role).toBe('opus_max');
    const onlyLocal = routeFrontierTask('repo_bootstrap', context([L2_QWEN]));
    expect(onlyLocal.ok && onlyLocal.value.tier).toBe('L2');
  });

  it('never launches a frontier model when air-gapped or using an external sidecar', () => {
    for (const over of [{ airgapped: true }, { externalSidecar: true }]) {
      const l2 = routeFrontierTask(
        'repo_bootstrap',
        context([CARBON, OPUS, L2_QWEN, L1_LLAMA], over),
      );
      expect(l2.ok && l2.value.tier).toBe('L2');
      const l1 = routeFrontierTask('repo_bootstrap', context([CARBON, L1_LLAMA], over));
      expect(l1.ok && l1.value.tier).toBe('L1');
    }
  });

  it('reports unavailable when nothing can serve the request', () => {
    const none = routeFrontierTask('rubber_duck', context([]));
    expect(!none.ok && none.error.code).toBe('unavailable');
    const airgapped = routeFrontierTask('rubber_duck', context([CARBON], { airgapped: true }));
    expect(!airgapped.ok && airgapped.error.details?.['reason']).toBe('no_local_model');
  });

  it('skips unverified local models and does not mutate its input', () => {
    const available: readonly AvailableModel[] = [{ ...L2_QWEN, verified: false }, L2_GEMMA];
    const snapshot = JSON.stringify(available);
    const result = routeFrontierTask('rubber_duck', context(available, { airgapped: true }));
    expect(result.ok && result.value.family.familyId).toBe('gemma');
    expect(JSON.stringify(available)).toBe(snapshot);
  });
});

describe('selectCrossFamilyCritic', () => {
  it('pairs a Carbon author with the Opus family and the reverse', () => {
    const ctx = context([CARBON, OPUS]);
    const forCarbon = selectCrossFamilyCritic(GEMINI, ctx);
    expect(forCarbon.ok && forCarbon.value.role).toBe('opus_max');
    const forOpus = selectCrossFamilyCritic(CLAUDE, ctx);
    expect(forOpus.ok && forOpus.value.role).toBe('carbon_max');
  });

  it('pairs a single cloud family with a local open-weight model of at least 27B', () => {
    const ctx = context([CARBON, L2_GEMMA, L2_QWEN]);
    const result = selectCrossFamilyCritic(GEMINI, ctx);
    expect(result.ok && result.value.family.familyId).toBe('qwen');
  });

  it('pairs two local open-weight families when no cloud model is installed', () => {
    const ctx = context([L2_GEMMA, L2_QWEN], { airgapped: true });
    const result = selectCrossFamilyCritic(GEMMA_9, ctx);
    expect(result.ok && result.value.family.familyId).toBe('qwen');
    const small = selectCrossFamilyCritic(
      QWEN_32,
      context([L2_GEMMA, L1_LLAMA, L2_QWEN], { airgapped: true }),
    );
    expect(small.ok && small.value.family.familyId).toBe('gemma');
  });

  it('never selects a cloud critic when air-gapped', () => {
    const result = selectCrossFamilyCritic(
      QWEN_32,
      context([CARBON, OPUS, L2_GEMMA], { airgapped: true }),
    );
    expect(result.ok && result.value.family.familyId).toBe('gemma');
  });

  it('returns the single installed family with the fallback banner', () => {
    const result = selectCrossFamilyCritic(GEMINI, context([CARBON]));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.family.familyId).toBe('google-gemini');
      expect(result.value.banners).toContain(SINGLE_FAMILY_FALLBACK_BANNER);
    }
  });

  it('refuses a same-family critic when two families exist but only the author family qualifies', () => {
    const ctx = context([CARBON, { role: 'local_l2', family: GEMMA_9, verified: true }]);
    const result = selectCrossFamilyCritic(GEMMA_9, ctx);
    expect(result.ok).toBe(true);
    const blocked = selectCrossFamilyCritic(GEMINI, context([CARBON, L2_GEMMA]));
    expect(!blocked.ok && blocked.error.code).toBe('invariant_violated');
    if (!blocked.ok) expect(blocked.error.details?.['reason']).toBe('same_family_critic');
  });

  it('reports unavailable when no model is installed', () => {
    const result = selectCrossFamilyCritic(GEMINI, context([]));
    expect(!result.ok && result.error.code).toBe('unavailable');
  });
});
