// SPDX-License-Identifier: Apache-2.0
// Blueprint manifest validation and lifecycle transitions.

import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';
import {
  BlueprintManifest,
  MODEL_CLASSES,
  THINKING_LEVELS,
  validate,
  type ModelClass,
  type ThinkingLevel,
} from '@ambrosio/schemas';

export { MODEL_CLASSES, THINKING_LEVELS, type ModelClass, type ThinkingLevel };

export const LANES = ['interactive', 'background'] as const;
export type Lane = (typeof LANES)[number];

export const BLUEPRINT_STATUSES = ['draft', 'published', 'retired'] as const;
export type BlueprintStatus = (typeof BLUEPRINT_STATUSES)[number];

export type Blueprint = {
  readonly manifest: BlueprintManifest;
  readonly status: BlueprintStatus;
};

const MODEL_CLASS_SET: ReadonlySet<string> = new Set(MODEL_CLASSES);
const LANE_SET: ReadonlySet<string> = new Set(LANES);
const SEMVER_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

function isSemVer(version: string): boolean {
  return SEMVER_PATTERN.test(version);
}

/** Validates a blueprint manifest and returns an immutable draft blueprint. */
export function validateBlueprint(manifest: unknown): Result<Blueprint, AppError> {
  const parsed = validate(BlueprintManifest, manifest);
  if (!parsed.ok) {
    return parsed;
  }
  const failingPaths: string[] = [];
  const value = parsed.value;
  if (!isSemVer(value.metadata.version)) {
    failingPaths.push('/metadata/version');
  }
  if (!LANE_SET.has(value.spec.lane)) {
    failingPaths.push('/spec/lane');
  }
  if (!MODEL_CLASS_SET.has(value.spec.modelClass)) {
    failingPaths.push('/spec/modelClass');
  }
  if (!THINKING_LEVELS.includes(value.spec.thinking)) {
    failingPaths.push('/spec/thinking');
  }
  if (value.spec.outputs.length < 1) {
    failingPaths.push('/spec/outputs');
  }
  const maxTurns = value.spec.budgets.maxTurns;
  if (maxTurns === undefined || !Number.isInteger(maxTurns) || maxTurns < 1) {
    failingPaths.push('/spec/budgets/maxTurns');
  }
  const timeoutSec = value.spec.budgets.timeoutSec;
  if (!Number.isInteger(timeoutSec) || timeoutSec < 1) {
    failingPaths.push('/spec/budgets/timeoutSec');
  }
  if (failingPaths.length > 0) {
    return err(
      appError('validation_failed', 'Blueprint manifest failed domain validation', {
        paths: failingPaths,
      }),
    );
  }
  return ok(
    Object.freeze({
      manifest: value,
      status: 'draft' as const,
    }),
  );
}

const ALLOWED_TRANSITIONS: Readonly<Record<BlueprintStatus, readonly BlueprintStatus[]>> = {
  draft: ['published', 'retired'],
  published: ['retired'],
  retired: [],
};

/** Applies an allowed blueprint status transition or rejects invalid moves. */
export function transitionBlueprintStatus(
  blueprint: Blueprint,
  next: BlueprintStatus,
): Result<Blueprint, AppError> {
  const allowed = ALLOWED_TRANSITIONS[blueprint.status];
  if (!allowed.includes(next)) {
    return err(
      appError('invariant_violated', 'Blueprint status transition is not allowed', {
        from: blueprint.status,
        to: next,
      }),
    );
  }
  return ok(
    Object.freeze({
      manifest: blueprint.manifest,
      status: next,
    }),
  );
}
