// SPDX-License-Identifier: Apache-2.0
// Flags proposals that claim more than their evidence supports: wider scope, universal wording
// without full coverage, or a looser classification. Flagged proposals are reviewed one by one.

import { CLASSIFICATION_RANK, effectiveClassification } from './effective-classification';
import type { Classification } from './unit';

export const SCOPE_BROADENED_FLAG = '[SCOPE BROADENED]';
export const CLASSIFICATION_LOOSENED_FLAG = '[CLASSIFICATION LOOSENED]';
export const UNIVERSAL_WORDS = ['all', 'always', 'never', 'every'] as const;

export type ScopeSet = {
  readonly entities: readonly string[];
  readonly paths: readonly string[];
  readonly environments: readonly string[];
  readonly versions: readonly string[];
};

export type ScopeBroadeningInput = {
  readonly proposalScopes: ScopeSet;
  readonly evidenceScopes: readonly ScopeSet[];
  readonly text: string;
  readonly evidenceCoversAll: boolean;
  readonly classification: Classification;
  readonly evidenceClassifications: readonly Classification[];
};

export type ScopeBroadeningResult = {
  readonly flags: readonly string[];
  readonly forceIndividualReview: boolean;
};

const DIMENSIONS = ['entities', 'paths', 'environments', 'versions'] as const;

function hasUniversalWord(text: string): boolean {
  const lower = text.toLowerCase();
  return UNIVERSAL_WORDS.some((word) => new RegExp(`(?<![a-z0-9])${word}(?![a-z0-9])`).test(lower));
}

export function checkScopeBroadening(input: ScopeBroadeningInput): ScopeBroadeningResult {
  const flags: string[] = [];
  const broader = DIMENSIONS.some((dimension) => {
    const covered = new Set(input.evidenceScopes.flatMap((scope) => scope[dimension]));
    return input.proposalScopes[dimension].some((item) => !covered.has(item));
  });
  if (broader || (!input.evidenceCoversAll && hasUniversalWord(input.text))) {
    flags.push(SCOPE_BROADENED_FLAG);
  }
  const required = effectiveClassification(
    'public',
    input.evidenceClassifications.map((classification) => ({ classification, withdrawn: false })),
  );
  if (CLASSIFICATION_RANK[input.classification] < CLASSIFICATION_RANK[required]) {
    flags.push(CLASSIFICATION_LOOSENED_FLAG);
  }
  return { flags, forceIndividualReview: flags.length > 0 };
}
