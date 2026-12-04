// SPDX-License-Identifier: Apache-2.0
// Dream Cycle risk classes for knowledge-bag changes.

import { appError, assertNever, err, ok, type AppError, type Result } from '@ambrosio/kernel';

export type BagRiskClass = 'A' | 'B' | 'C' | 'D';

export type BagChangeTarget =
  | { readonly kind: 'reference'; readonly key: string }
  | { readonly kind: 'agent_package'; readonly path: string };

export type BagChange =
  | {
      readonly target: BagChangeTarget;
      readonly kind: 'usage_counter';
      readonly field: 'injected' | 'cited';
      readonly before: number;
      readonly after: number;
    }
  | {
      readonly target: BagChangeTarget;
      readonly kind: 'weight';
      readonly before: number;
      readonly after: number;
    }
  | {
      readonly target: BagChangeTarget;
      readonly kind: 'last_verified_sha';
      readonly before: string | undefined;
      readonly after: string;
    }
  | {
      readonly target: BagChangeTarget;
      readonly kind: 'reanchor';
      readonly beforeSha: string | undefined;
      readonly afterSha: string;
      readonly identicalSnippet: boolean;
    }
  | {
      readonly target: BagChangeTarget;
      readonly kind: 'new_reference';
      readonly referenceKey: string;
    }
  | {
      readonly target: BagChangeTarget;
      readonly kind: 'merge' | 'split' | 'retirement';
      readonly referenceKey: string;
    }
  | {
      readonly target: BagChangeTarget;
      readonly kind: 'normative';
      readonly text: string;
    };

export type CurationToggles = {
  readonly autoApplyMetadata: boolean;
};

function isPackageTarget(change: BagChange): boolean {
  return change.target.kind === 'agent_package';
}

/** Classifies a proposed bag change into Dream Cycle risk classes. */
export function classifyBagChange(change: BagChange): Result<BagRiskClass, AppError> {
  if (isPackageTarget(change)) {
    return err(
      appError('invariant_violated', 'agent packages are read-only to automated processes'),
    );
  }

  switch (change.kind) {
    case 'usage_counter':
    case 'weight':
    case 'last_verified_sha':
      return ok('A');
    case 'reanchor':
      return ok(change.identicalSnippet ? 'A' : 'C');
    case 'new_reference':
      return ok('B');
    case 'merge':
    case 'split':
    case 'retirement':
      return ok('C');
    case 'normative':
      return ok('D');
    default:
      assertNever(change);
  }
}

/** True only for reversible Class A metadata when the auto-apply toggle is on. */
export function canAutoApply(
  change: BagChange,
  toggles: CurationToggles,
): Result<boolean, AppError> {
  const classified = classifyBagChange(change);
  if (!classified.ok) {
    return err(classified.error);
  }
  if (classified.value !== 'A') {
    return ok(false);
  }
  if (!toggles.autoApplyMetadata) {
    return ok(false);
  }
  if (!hasReversibleBefore(change)) {
    return ok(false);
  }
  return ok(true);
}

function hasReversibleBefore(change: BagChange): boolean {
  switch (change.kind) {
    case 'usage_counter':
    case 'weight':
      return true;
    case 'last_verified_sha':
      return change.before !== undefined;
    case 'reanchor':
      return change.beforeSha !== undefined;
    case 'new_reference':
    case 'merge':
    case 'split':
    case 'retirement':
    case 'normative':
      return false;
    default:
      assertNever(change);
  }
}
