// SPDX-License-Identifier: Apache-2.0
// Data classification lattice and scan escalation.

import { CLASSIFICATIONS, type Classification } from '@ambrosio/schemas';

import type { ScanCounts } from './redaction';

export const CLASSIFICATION_ORDER: readonly Classification[] = CLASSIFICATIONS;

const RANK: Readonly<Record<Classification, number>> = {
  public: 0,
  internal: 1,
  confidential: 2,
  restricted: 3,
};

/** Returns negative when `left` is less sensitive than `right`. */
export function compareClassification(left: Classification, right: Classification): number {
  return RANK[left] - RANK[right];
}

/** Highest sensitivity in `list`; empty list yields `public`. */
export function maxClassification(list: readonly Classification[]): Classification {
  if (list.length === 0) {
    return 'public';
  }
  let current: Classification = list[0] ?? 'public';
  for (const entry of list) {
    if (compareClassification(entry, current) > 0) {
      current = entry;
    }
  }
  return current;
}

/** True when `value` is at or below the `ceiling` sensitivity. */
export function isAtMost(value: Classification, ceiling: Classification): boolean {
  return compareClassification(value, ceiling) <= 0;
}

/** Unknown values fail closed to `restricted`. */
export function parseClassificationOrRestricted(value: unknown): Classification {
  if (typeof value !== 'string') {
    return 'restricted';
  }
  for (const allowed of CLASSIFICATION_ORDER) {
    if (allowed === value) {
      return allowed;
    }
  }
  return 'restricted';
}

/** Restricted content must not enter model prompts. */
export function canEnterPrompt(classification: Classification): boolean {
  return classification !== 'restricted';
}

/** Elevates to `restricted` when scan found credentials, PII or customer identifiers. */
export function escalateForScan(declared: Classification, scanCounts: ScanCounts): Classification {
  if (scanCounts.secrets > 0 || scanCounts.pii > 0 || scanCounts.customerIds > 0) {
    return 'restricted';
  }
  return declared;
}
