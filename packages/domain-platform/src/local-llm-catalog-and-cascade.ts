// SPDX-License-Identifier: Apache-2.0
// Local model catalogue by hardware tier, the licence gate and the L0 to L3 cascade resolution.

import { appError, assertNever, err, ok, type Result } from '@ambrosio/kernel';
import type { CascadeTier, Classification, HardwareTier } from '@ambrosio/schemas';

import { compareClassification } from './classification';

export const APPROVED_LOCAL_LICENSES = [
  'Apache-2.0',
  'MIT',
  'BSD-3-Clause',
  'Llama-4-Community',
] as const;

export interface CatalogEntry {
  readonly modelId: string;
  readonly family: string;
  readonly tier: HardwareTier;
  readonly license: string;
  readonly assignedTier: 'L1' | 'L2';
  readonly jobs: readonly string[];
}

const SMALL_JOBS = ['classification', 'embedding', 'extraction'] as const;
const GENERAL_JOBS = ['summarisation', 'triage', 'extraction', 'classification'] as const;

function entry(
  modelId: string,
  family: string,
  tier: HardwareTier,
  license: string,
  assignedTier: 'L1' | 'L2',
  jobs: readonly string[],
): CatalogEntry {
  return Object.freeze({ modelId, family, tier, license, assignedTier, jobs });
}

export const LOCAL_MODEL_CATALOG: readonly CatalogEntry[] = Object.freeze([
  entry('openjev', 'openjev', 'le_4gb', 'Apache-2.0', 'L1', SMALL_JOBS),
  entry('gliner2.5-decide', 'gliner', 'le_4gb', 'Apache-2.0', 'L1', [
    'classification',
    'extraction',
  ]),
  entry('bge-m3', 'bge', 'le_4gb', 'MIT', 'L1', ['embedding']),
  entry('nomic-embed-text-v2', 'nomic-embed', 'le_4gb', 'Apache-2.0', 'L1', ['embedding']),
  entry('qwen3.5-9b', 'qwen', 'gb_8_12', 'Apache-2.0', 'L2', GENERAL_JOBS),
  entry('gemma-4-e4b', 'gemma', 'gb_8_12', 'Apache-2.0', 'L2', GENERAL_JOBS),
  entry('gemma-4-12b', 'gemma', 'gb_8_12', 'Apache-2.0', 'L2', GENERAL_JOBS),
  entry('qwen3.8-27b', 'qwen', 'gb_16_32', 'Apache-2.0', 'L2', GENERAL_JOBS),
  entry('gemma-4-31b', 'gemma', 'gb_16_32', 'Apache-2.0', 'L2', GENERAL_JOBS),
  entry('qwen3.6-35b-a3b', 'qwen', 'gb_16_32', 'Apache-2.0', 'L2', GENERAL_JOBS),
  entry('qwen3.5-122b-a10b', 'qwen', 'gb_48_plus', 'Apache-2.0', 'L2', GENERAL_JOBS),
  entry('llama-4-scout', 'llama', 'gb_48_plus', 'Llama-4-Community', 'L2', GENERAL_JOBS),
  entry('deepseek-v4-flash', 'deepseek', 'gb_48_plus', 'MIT', 'L2', GENERAL_JOBS),
]);

const TIER_ORDER: readonly HardwareTier[] = ['le_4gb', 'gb_8_12', 'gb_16_32', 'gb_48_plus'];

const TIER_UPPER_BOUND_GB: Readonly<Record<Exclude<HardwareTier, 'gb_48_plus'>, number>> = {
  le_4gb: 4,
  gb_8_12: 12,
  gb_16_32: 32,
};

/** Maps free memory in GiB to the largest hardware tier that fits; boundaries are inclusive. */
export function hardwareTierFor(memoryGb: number): HardwareTier {
  if (!Number.isFinite(memoryGb) || memoryGb < 0) {
    return 'le_4gb';
  }
  for (const tier of TIER_ORDER) {
    if (tier === 'gb_48_plus') {
      break;
    }
    if (memoryGb <= TIER_UPPER_BOUND_GB[tier]) {
      return tier;
    }
  }
  return 'gb_48_plus';
}

/** Lower boundary of a tier in GiB: memory must be above it to land in that tier. */
export function minimumMemoryGbFor(tier: HardwareTier): number {
  switch (tier) {
    case 'le_4gb':
      return 0;
    case 'gb_8_12':
      return TIER_UPPER_BOUND_GB.le_4gb;
    case 'gb_16_32':
      return TIER_UPPER_BOUND_GB.gb_8_12;
    case 'gb_48_plus':
      return TIER_UPPER_BOUND_GB.gb_16_32;
    default:
      return assertNever(tier);
  }
}

function approvedLicense(license: string): boolean {
  return (APPROVED_LOCAL_LICENSES as readonly string[]).includes(license);
}

export function checkLocalLicense(license: string): Result<void> {
  if (approvedLicense(license)) {
    return ok(undefined);
  }
  return err(
    appError('validation_failed', 'Local model licence is not on the approved open-source list.', {
      license,
      approved: [...APPROVED_LOCAL_LICENSES],
    }),
  );
}

/** Entries that fit the host tier, largest tier first then by model id; unapproved licences drop out. */
export function recommendLocalModels(
  memoryGb: number,
  catalog: readonly CatalogEntry[] = LOCAL_MODEL_CATALOG,
): readonly CatalogEntry[] {
  const hostRank = TIER_ORDER.indexOf(hardwareTierFor(memoryGb));
  return catalog
    .filter((candidate) => TIER_ORDER.indexOf(candidate.tier) <= hostRank)
    .filter((candidate) => approvedLicense(candidate.license))
    .sort((a, b) => {
      const byTier = TIER_ORDER.indexOf(b.tier) - TIER_ORDER.indexOf(a.tier);
      if (byTier !== 0) {
        return byTier;
      }
      if (a.modelId < b.modelId) {
        return -1;
      }
      return a.modelId > b.modelId ? 1 : 0;
    });
}

export type CascadeContext = {
  airgapped: boolean;
  storageScope: 'brain' | 'external_sidecar' | 'ephemeral';
  airgapSidecars: boolean;
  modelsLocal: 'on' | 'off';
  classification: Classification;
  available: { L1: boolean; L2: boolean; L3: boolean };
};

export type CascadeJob = { id: string; deterministicPossible: boolean; minTier: CascadeTier };

const TIER_RANK: Readonly<Record<CascadeTier, number>> = { L0: 0, L1: 1, L2: 2, L3: 3 };
const MODEL_TIERS: readonly Exclude<CascadeTier, 'L0'>[] = ['L1', 'L2', 'L3'];

/**
 * Picks the cheapest permitted tier. Air-gapped, sidecar and restricted work never leaves local
 * models: when no local tier is available the result is a failure, not a cloud fallback.
 */
export function resolveCascadeTier(
  job: CascadeJob,
  ctx: CascadeContext,
): Result<{ tier: CascadeTier; maxTier: CascadeTier }> {
  const localOnly =
    ctx.airgapped ||
    (ctx.storageScope === 'external_sidecar' && ctx.airgapSidecars) ||
    compareClassification(ctx.classification, 'restricted') >= 0;
  const maxTier: CascadeTier = localOnly ? 'L2' : 'L3';
  if (job.deterministicPossible) {
    return ok({ tier: 'L0', maxTier });
  }
  const available: Readonly<Record<'L1' | 'L2' | 'L3', boolean>> = {
    L1: ctx.modelsLocal === 'on' && ctx.available.L1,
    L2: ctx.modelsLocal === 'on' && ctx.available.L2,
    L3: ctx.available.L3,
  };
  for (const tier of MODEL_TIERS) {
    if (
      available[tier] &&
      TIER_RANK[tier] >= TIER_RANK[job.minTier] &&
      TIER_RANK[tier] <= TIER_RANK[maxTier]
    ) {
      return ok({ tier, maxTier });
    }
  }
  const reason =
    maxTier === 'L2' ? 'local_runtime_unavailable_for_airgapped_sidecar' : 'no_tier_available';
  return err(
    appError('unavailable', 'No permitted model tier is available for this job.', {
      reason,
      jobId: job.id,
      maxTier,
    }),
  );
}
