// SPDX-License-Identifier: Apache-2.0
// Token-budgeted context packing into a context manifest with maximal marginal relevance.
// Superseded by context-pack-compiler-v2; kept for callers that still use the first-generation
// manifest.

import {
  appError,
  err,
  estimateTokens,
  hashPayload,
  ok,
  type AppError,
  type Result,
} from '@ambrosio/kernel';
import type { ContextItem, ContextManifest } from '@ambrosio/schemas';
import { settingDefault } from '@ambrosio/schemas';

import type { Classification } from './unit';

// Default chosen: per-class token ceilings aligned with common blueprint context limits.
export const CONTEXT_BUDGETS_BY_MODEL_CLASS = {
  'fast-coder': 20_000,
  planner: 16_000,
  writer: 16_000,
  'deep-reasoner': 20_000,
  reviewer: 12_000,
  verifier: 12_000,
} as const;

export type ContextModelClass = keyof typeof CONTEXT_BUDGETS_BY_MODEL_CLASS;

// Default chosen: relevance-versus-diversity tradeoff for maximal marginal relevance.
export const MMR_LAMBDA = 0.7 as const;

export type PackCandidate = {
  readonly type: ContextItem['type'];
  readonly ref: string;
  readonly text: string;
  readonly reason?: string;
  readonly mandatory?: boolean;
  readonly classification?: Classification;
  readonly diversityKey?: string;
  readonly relevance?: number;
};

export type BagReferencePackItem = {
  readonly ref: string;
  readonly text: string;
  readonly tokens: number;
  readonly unconfirmed?: boolean;
  readonly classification?: Classification;
};

export type PackContextInput = {
  readonly stepId: string;
  readonly modelClass: string;
  readonly mandatory: readonly PackCandidate[];
  readonly ranked: readonly PackCandidate[];
  readonly bagReferences?: readonly BagReferencePackItem[];
  readonly bagTokenBudget?: number;
  readonly bagSnapshotHash?: string;
  readonly policyBundleHash?: string;
  readonly brainWatermark?: number;
};

const DEFAULT_BAG_TOKEN_BUDGET = settingDefault('bags.tokenBudgetPerStep');

function isContextModelClass(value: string): value is ContextModelClass {
  return Object.prototype.hasOwnProperty.call(CONTEXT_BUDGETS_BY_MODEL_CLASS, value);
}

const CLASSIFICATION_REQUIRED_ITEM_TYPES = new Set<ContextItem['type']>([
  'ku',
  'reference',
  'code-example',
  'artifact',
]);

function isRestricted(classification: Classification | undefined): boolean {
  return classification === 'restricted';
}

function requiresClassification(type: ContextItem['type']): boolean {
  return CLASSIFICATION_REQUIRED_ITEM_TYPES.has(type);
}

function isValidBagTokenCount(tokens: number): boolean {
  return Number.isFinite(tokens) && Number.isInteger(tokens) && tokens >= 0;
}

function diversityText(candidate: Pick<PackCandidate, 'diversityKey' | 'text' | 'ref'>): string {
  return candidate.diversityKey ?? candidate.text;
}

function tokenize(text: string): Set<string> {
  const normalized = text.trim().toLowerCase();
  if (normalized.length === 0) {
    return new Set<string>();
  }
  return new Set(normalized.split(/\s+/));
}

function jaccardSimilarity(left: string, right: string): number {
  const leftTokens = tokenize(left);
  const rightTokens = tokenize(right);
  if (leftTokens.size === 0 && rightTokens.size === 0) {
    return 1;
  }
  if (leftTokens.size === 0 || rightTokens.size === 0) {
    return 0;
  }
  let intersection = 0;
  for (const token of leftTokens) {
    if (rightTokens.has(token)) {
      intersection += 1;
    }
  }
  const union = leftTokens.size + rightTokens.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function maxSimilarity(candidate: PackCandidate, selected: readonly PackCandidate[]): number {
  if (selected.length === 0) {
    return 0;
  }
  const key = diversityText(candidate);
  let max = 0;
  for (const item of selected) {
    const otherKey = diversityText(item);
    const similarity = jaccardSimilarity(key, otherKey);
    if (similarity > max) {
      max = similarity;
    }
  }
  return max;
}

function packItem(candidate: PackCandidate, tokens: number): ContextItem {
  return {
    type: candidate.type,
    ref: candidate.ref,
    reason: candidate.reason,
    tokens,
  };
}

/** Packs mandatory items, bag references and ranked candidates without mid-item truncation. */
export function packContext(input: PackContextInput): Result<ContextManifest, AppError> {
  if (!isContextModelClass(input.modelClass)) {
    return err(appError('validation_failed', 'unknown model class'));
  }

  const budgetTokens = CONTEXT_BUDGETS_BY_MODEL_CLASS[input.modelClass];
  const allCandidates = [...input.mandatory, ...input.ranked];
  for (const candidate of allCandidates) {
    if (requiresClassification(candidate.type) && candidate.classification === undefined) {
      return err(
        appError('invariant_violated', 'classification is required for packable context items'),
      );
    }
    if (isRestricted(candidate.classification)) {
      return err(appError('invariant_violated', 'restricted content cannot appear in context'));
    }
  }
  for (const bagRef of input.bagReferences ?? []) {
    if (bagRef.classification === undefined) {
      return err(
        appError('invariant_violated', 'classification is required for packable context items'),
      );
    }
    if (isRestricted(bagRef.classification)) {
      return err(appError('invariant_violated', 'restricted content cannot appear in context'));
    }
  }

  const items: ContextItem[] = [];
  let usedTokens = 0;

  for (const mandatory of input.mandatory) {
    const tokens = estimateTokens(mandatory.text);
    if (usedTokens + tokens > budgetTokens) {
      return err(appError('budget_exceeded', 'mandatory items exceed the token budget'));
    }
    usedTokens += tokens;
    items.push(packItem(mandatory, tokens));
  }

  const bagBudget = input.bagTokenBudget ?? DEFAULT_BAG_TOKEN_BUDGET;
  let bagUsed = 0;
  for (const bagRef of input.bagReferences ?? []) {
    if (!isValidBagTokenCount(bagRef.tokens)) {
      return err(
        appError('validation_failed', 'bag reference token count must be a non-negative integer'),
      );
    }
    if (bagUsed + bagRef.tokens > bagBudget) {
      continue;
    }
    if (usedTokens + bagRef.tokens > budgetTokens) {
      continue;
    }
    bagUsed += bagRef.tokens;
    usedTokens += bagRef.tokens;
    items.push({
      type: 'reference',
      ref: bagRef.ref,
      reason: bagRef.unconfirmed ? 'unconfirmed bag reference' : 'bag reference',
      tokens: bagRef.tokens,
    });
  }

  const selectedRanked: PackCandidate[] = [];
  const pool = input.ranked
    .filter((candidate) => !candidate.mandatory)
    .map((candidate, index) => ({
      ...candidate,
      relevance: candidate.relevance ?? 1 / (index + 1),
    }));
  while (pool.length > 0) {
    let bestIndex = -1;
    let bestScore = Number.NEGATIVE_INFINITY;
    for (let index = 0; index < pool.length; index += 1) {
      const candidate = pool[index];
      if (!candidate) {
        continue;
      }
      const tokens = estimateTokens(candidate.text);
      if (usedTokens + tokens > budgetTokens) {
        continue;
      }
      const relevance = candidate.relevance ?? 0;
      const mmr =
        MMR_LAMBDA * relevance - (1 - MMR_LAMBDA) * maxSimilarity(candidate, selectedRanked);
      if (mmr > bestScore) {
        bestScore = mmr;
        bestIndex = index;
      }
    }
    if (bestIndex < 0) {
      break;
    }
    const chosen = pool[bestIndex];
    if (!chosen) {
      break;
    }
    pool.splice(bestIndex, 1);
    const tokens = estimateTokens(chosen.text);
    usedTokens += tokens;
    selectedRanked.push(chosen);
    items.push(packItem(chosen, tokens));
  }

  const manifestWithoutHash = {
    stepId: input.stepId,
    budgetTokens,
    usedTokens,
    items,
    ...(input.policyBundleHash !== undefined ? { policyBundleHash: input.policyBundleHash } : {}),
    ...(input.brainWatermark !== undefined ? { brainWatermark: input.brainWatermark } : {}),
    ...(input.bagSnapshotHash !== undefined ? { bagSnapshotHash: input.bagSnapshotHash } : {}),
  };

  const hash = hashPayload(manifestWithoutHash);
  return ok({ ...manifestWithoutHash, hash });
}
