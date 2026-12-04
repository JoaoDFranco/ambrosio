// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { HARDWARE_TIERS } from '@ambrosio/schemas';

import {
  APPROVED_LOCAL_LICENSES,
  LOCAL_MODEL_CATALOG,
  checkLocalLicense,
  hardwareTierFor,
  minimumMemoryGbFor,
  recommendLocalModels,
  resolveCascadeTier,
  type CascadeContext,
  type CascadeJob,
} from './local-llm-catalog-and-cascade';

const CTX: CascadeContext = {
  airgapped: false,
  storageScope: 'brain',
  airgapSidecars: false,
  modelsLocal: 'on',
  classification: 'internal',
  available: { L1: true, L2: true, L3: true },
};

const JOB: CascadeJob = { id: 'triage', deterministicPossible: false, minTier: 'L1' };

describe('local model catalogue', () => {
  it('maps memory just above each tier lower boundary back to that tier', () => {
    for (const tier of HARDWARE_TIERS) {
      expect(hardwareTierFor(minimumMemoryGbFor(tier) + 0.5)).toBe(tier);
    }
  });

  it('returns 0, 4, 12 and 32 GiB as lower boundaries in tier order', () => {
    expect(HARDWARE_TIERS.map((tier) => minimumMemoryGbFor(tier))).toEqual([0, 4, 12, 32]);
  });

  it('places the boundaries at 4, 12, 32 and 33 GiB', () => {
    expect(hardwareTierFor(4)).toBe('le_4gb');
    expect(hardwareTierFor(12)).toBe('gb_8_12');
    expect(hardwareTierFor(32)).toBe('gb_16_32');
    expect(hardwareTierFor(33)).toBe('gb_48_plus');
  });

  it('rejects a non-commercial licence and accepts every approved one', () => {
    const result = checkLocalLicense('CC-BY-NC-4.0');
    expect(result.ok).toBe(false);
    for (const license of APPROVED_LOCAL_LICENSES) {
      expect(checkLocalLicense(license).ok).toBe(true);
    }
  });

  it('recommends models at or below the host tier, highest tier first then by id', () => {
    const picks = recommendLocalModels(10);
    expect(picks.every((pick) => pick.tier === 'le_4gb' || pick.tier === 'gb_8_12')).toBe(true);
    expect(picks[0]?.tier).toBe('gb_8_12');
    const ids = picks.filter((pick) => pick.tier === 'gb_8_12').map((pick) => pick.modelId);
    expect(ids).toEqual([...ids].sort());
  });

  it('filters out entries with an unapproved licence', () => {
    const catalog = [
      ...LOCAL_MODEL_CATALOG,
      {
        modelId: 'restricted-model',
        family: 'example',
        tier: 'le_4gb' as const,
        license: 'CC-BY-NC-4.0',
        assignedTier: 'L1' as const,
        jobs: ['classification'],
      },
    ];
    expect(recommendLocalModels(64, catalog).map((pick) => pick.modelId)).not.toContain(
      'restricted-model',
    );
  });

  it('assigns L1 to the smallest tier and L2 to the rest', () => {
    for (const model of LOCAL_MODEL_CATALOG) {
      expect(model.assignedTier).toBe(model.tier === 'le_4gb' ? 'L1' : 'L2');
    }
  });
});

describe('cascade tier resolution', () => {
  it('runs a deterministic job at L0', () => {
    const result = resolveCascadeTier({ ...JOB, deterministicPossible: true }, CTX);
    expect(result).toEqual({ ok: true, value: { tier: 'L0', maxTier: 'L3' } });
  });

  it('picks the lowest available tier at or above the minimum', () => {
    expect(resolveCascadeTier({ ...JOB, minTier: 'L2' }, CTX)).toEqual({
      ok: true,
      value: { tier: 'L2', maxTier: 'L3' },
    });
  });

  it('fails closed for an air-gapped job when L2 is down and never selects L3', () => {
    const result = resolveCascadeTier(
      { ...JOB, minTier: 'L2' },
      { ...CTX, airgapped: true, available: { L1: true, L2: false, L3: true } },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('unavailable');
      expect(result.error.details?.['reason']).toBe(
        'local_runtime_unavailable_for_airgapped_sidecar',
      );
    }
  });

  it('fails closed for an external sidecar job when air-gapped sidecars are enforced', () => {
    const result = resolveCascadeTier(
      { ...JOB, minTier: 'L2' },
      {
        ...CTX,
        storageScope: 'external_sidecar',
        airgapSidecars: true,
        available: { L1: false, L2: false, L3: true },
      },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('unavailable');
      expect(result.error.details?.['reason']).toBe(
        'local_runtime_unavailable_for_airgapped_sidecar',
      );
    }
  });

  it('allows an external sidecar job to use L3 when sidecars are not air-gapped', () => {
    const result = resolveCascadeTier(
      { ...JOB, minTier: 'L2' },
      {
        ...CTX,
        storageScope: 'external_sidecar',
        airgapSidecars: false,
        available: { L1: false, L2: false, L3: true },
      },
    );
    expect(result).toEqual({ ok: true, value: { tier: 'L3', maxTier: 'L3' } });
  });

  it('caps restricted classification at L2', () => {
    const result = resolveCascadeTier(
      { ...JOB, minTier: 'L2' },
      { ...CTX, classification: 'restricted', available: { L1: true, L2: false, L3: true } },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('unavailable');
      expect(result.error.details?.['reason']).toBe(
        'local_runtime_unavailable_for_airgapped_sidecar',
      );
    }
  });

  it('recommends the smallest tier when memory cannot be read', () => {
    expect(hardwareTierFor(Number.NaN)).toBe('le_4gb');
    expect(recommendLocalModels(Number.NaN).every((entry) => entry.tier === 'le_4gb')).toBe(true);
  });

  it('routes a brain-scope job to L3 when local models are off', () => {
    const result = resolveCascadeTier(JOB, { ...CTX, modelsLocal: 'off' });
    expect(result).toEqual({ ok: true, value: { tier: 'L3', maxTier: 'L3' } });
  });

  it('reports no_tier_available when nothing is available and the job is not local-only', () => {
    const result = resolveCascadeTier(JOB, {
      ...CTX,
      available: { L1: false, L2: false, L3: false },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.details?.['reason']).toBe('no_tier_available');
    }
  });
});
