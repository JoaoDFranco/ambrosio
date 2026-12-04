// SPDX-License-Identifier: Apache-2.0
// Pure transforms mirrored by V015 deterministic backfills on nullable columns.

import type { Classification } from '@ambrosio/schemas';

import { authorityClassForSourceKind } from './authority-matrix';
import type { AuthoritySourceOrigin } from './authority-matrix';
import { effectiveClassification } from './effective-classification';

export function fallbackOriginKey(contentHash: string): string {
  return `src:${contentHash}`;
}

export function fallbackAuthorityClass(
  kind: string,
  origin: AuthoritySourceOrigin,
): ReturnType<typeof authorityClassForSourceKind> {
  return authorityClassForSourceKind(kind, origin);
}

export function backfillEffectiveClassification(input: {
  readonly unitClassification: Classification;
  readonly evidenceClassifications: readonly Classification[];
}): Classification {
  return effectiveClassification(
    input.unitClassification,
    input.evidenceClassifications.map((classification) => ({
      classification,
      withdrawn: false,
    })),
  );
}