// SPDX-License-Identifier: Apache-2.0
// Content and effective-view hashes for pinned blueprint versions.

import { appError, err, ok, hashPayload, type AppError, type Result } from '@ambrosio/kernel';
import type { BlueprintManifest } from '@ambrosio/schemas';

import type { EffectiveBlueprint } from './compose';

export type BlueprintPackageFile = {
  readonly path: string;
  readonly content: string;
};

export type BlueprintPin = {
  readonly key: string;
  readonly version: string;
  readonly contentHash: string;
  readonly effectiveHash: string;
};

function comparePath(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}

function sortedPackagePayload(
  manifest: BlueprintManifest,
  files: readonly BlueprintPackageFile[],
): Result<
  {
    readonly manifest: BlueprintManifest;
    readonly files: readonly { readonly path: string; readonly content: string }[];
  },
  AppError
> {
  const sorted = [...files].sort((left, right) => comparePath(left.path, right.path));
  for (let index = 1; index < sorted.length; index += 1) {
    const previous = sorted[index - 1];
    const current = sorted[index];
    if (previous !== undefined && current !== undefined && previous.path === current.path) {
      return err(
        appError('validation_failed', 'Blueprint package contains duplicate file paths', {
          path: current.path,
        }),
      );
    }
  }
  return ok({
    manifest,
    files: sorted.map((file) => Object.freeze({ path: file.path, content: file.content })),
  });
}

/** Hashes the manifest and package files in a path-stable canonical form. */
export function blueprintContentHash(
  manifest: BlueprintManifest,
  files: readonly BlueprintPackageFile[],
): Result<string, AppError> {
  const payload = sortedPackagePayload(manifest, files);
  if (!payload.ok) {
    return payload;
  }
  return ok(hashPayload(payload.value));
}

function effectiveHashPayload(effective: EffectiveBlueprint): Readonly<Record<string, unknown>> {
  return {
    key: effective.blueprint.manifest.metadata.key,
    version: effective.blueprint.manifest.metadata.version,
    status: effective.blueprint.status,
    contentHash: effective.contentHash,
    modelClass: effective.modelClass,
    thinking: effective.thinking,
    skills: effective.skills,
    rubrics: effective.rubrics,
    budgets: effective.budgets,
    tools: effective.tools,
    repoGuidance: effective.repoGuidance,
    provenance: effective.provenance,
    overlays: effective.overlays,
  };
}

/** Hashes the composed effective blueprint including overlays and provenance. */
export function effectiveBlueprintHash(effective: EffectiveBlueprint): string {
  return hashPayload(effectiveHashPayload(effective));
}

/** Builds a run pin from the effective blueprint and its content hash. */
export function pinBlueprint(effective: EffectiveBlueprint): BlueprintPin {
  return Object.freeze({
    key: effective.blueprint.manifest.metadata.key,
    version: effective.blueprint.manifest.metadata.version,
    contentHash: effective.contentHash,
    effectiveHash: effectiveBlueprintHash(effective),
  });
}

/** Rejects pins whose content or effective hashes no longer match the current blueprint. */
export function verifyPin(pin: BlueprintPin, current: EffectiveBlueprint): Result<void, AppError> {
  const latest = pinBlueprint(current);
  if (latest.contentHash !== pin.contentHash || latest.effectiveHash !== pin.effectiveHash) {
    return err(
      appError('stale', 'Pinned blueprint version no longer matches the current effective view', {
        expectedContentHash: pin.contentHash,
        actualContentHash: latest.contentHash,
        expectedEffectiveHash: pin.effectiveHash,
        actualEffectiveHash: latest.effectiveHash,
      }),
    );
  }
  return ok(undefined);
}
