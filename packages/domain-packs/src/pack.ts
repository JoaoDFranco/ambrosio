// SPDX-License-Identifier: Apache-2.0
// Pack manifest validation for configuration overlays.

import { ok, type AppError, type Result } from '@ambrosio/kernel';
import type { PackManifest as PackManifestType } from '@ambrosio/schemas';
import { validateById } from '@ambrosio/schemas';

export type { PackManifestType as PackManifest };

/** One parsed file carried with a loaded pack (no disk I/O). */
export type LoadedPackFile = {
  readonly path: string;
  readonly data: unknown;
};

/** Manifest plus parsed content files ready for lint and merge. */
export type LoadedPack = {
  readonly manifest: PackManifestType;
  readonly files: readonly LoadedPackFile[];
};

export type LintRuleId =
  | 'unknown-key'
  | 'missing-reference'
  | 'duplicate-key'
  | 'locked-key-violation'
  | 'incompatible-core'
  | 'unresolved-dependency';

/** One lint finding tied to a pack file and JSON path. */
export type LintIssue = {
  readonly rule: LintRuleId;
  readonly severity: 'error' | 'warning';
  readonly packId: string;
  readonly file: string;
  readonly path: string;
  readonly message: string;
};

export type LintReport = {
  readonly issues: readonly LintIssue[];
  readonly hasErrors: boolean;
};

/** Validates raw data against the published pack manifest schema. */
export function validatePackManifest(raw: unknown): Result<PackManifestType, AppError> {
  const result = validateById('ambrosio.pack-manifest@1', raw);
  if (!result.ok) {
    return result;
  }
  return ok(result.value as PackManifestType);
}
