// SPDX-License-Identifier: Apache-2.0
// Effective classification: the most restrictive level over a unit and its live evidence.

import type { Classification } from '@ambrosio/schemas';

export const CLASSIFICATION_RANK: Readonly<Record<Classification, number>> = {
  public: 0,
  internal: 1,
  confidential: 2,
  restricted: 3,
};

export function effectiveClassification(
  unit: Classification,
  evidence: readonly { readonly classification: Classification; readonly withdrawn: boolean }[],
): Classification {
  let current = unit;
  for (const item of evidence) {
    if (
      !item.withdrawn &&
      CLASSIFICATION_RANK[item.classification] > CLASSIFICATION_RANK[current]
    ) {
      current = item.classification;
    }
  }
  return current;
}

/** True when content of the effective level may be served under the ceiling. */
export function canServe(effective: Classification, ceiling: Classification): boolean {
  return CLASSIFICATION_RANK[effective] <= CLASSIFICATION_RANK[ceiling];
}
