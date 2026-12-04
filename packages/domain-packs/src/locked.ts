// SPDX-License-Identifier: Apache-2.0
// Locked configuration paths: only core and org may declare locks.

import { appError, err, ok, type Result } from '@ambrosio/kernel';

import { layerRank, LOCKING_LAYERS, type Layer, type LayerInput } from './layers';

export type LockDeclarationInput = Pick<LayerInput, 'layer' | 'packId' | 'lockedKeys'>;

/** Attempt to change a locked path or an invalid lock declaration. */
export type LockedKeyViolation = {
  readonly path: string;
  readonly layer: Layer;
  readonly packId: string;
  readonly attemptedValue?: unknown;
};

/** A lock path and the lowest-precedence layer that declared it. */
export type LockDeclaration = {
  readonly path: string;
  readonly layer: Layer;
};

export type CollectedLocks = {
  readonly prefixes: readonly string[];
  readonly declarations: readonly LockDeclaration[];
  readonly violations: readonly LockedKeyViolation[];
};

const LOCKING_LAYER_SET: ReadonlySet<Layer> = new Set(LOCKING_LAYERS);

/** Accepts lock declarations only from core and org; other layers produce violations. */
export function collectLockedKeys(inputs: readonly LockDeclarationInput[]): CollectedLocks {
  const violations: LockedKeyViolation[] = [];
  const declaringLayer = new Map<string, Layer>();

  for (const input of inputs) {
    const keys = input.lockedKeys;
    if (keys === undefined || keys.length === 0) {
      continue;
    }
    if (!LOCKING_LAYER_SET.has(input.layer)) {
      for (const path of keys) {
        violations.push({
          path,
          layer: input.layer,
          packId: input.packId,
        });
      }
      continue;
    }
    for (const path of keys) {
      const existing = declaringLayer.get(path);
      if (existing === undefined || layerRank(input.layer) < layerRank(existing)) {
        declaringLayer.set(path, input.layer);
      }
    }
  }

  const declarations = [...declaringLayer]
    .map(([path, layer]) => Object.freeze({ path, layer }))
    .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  const prefixes = declarations.map((declaration) => declaration.path);
  return {
    prefixes: Object.freeze(prefixes),
    declarations: Object.freeze(declarations),
    violations: Object.freeze(violations.slice()),
  };
}

/** Lock paths that bind `layer`: a lock applies only to layers after the one that declared it. */
export function bindingLockPrefixes(
  declarations: readonly LockDeclaration[],
  layer: Layer,
): readonly string[] {
  const rank = layerRank(layer);
  return declarations
    .filter((declaration) => rank > layerRank(declaration.layer))
    .map((declaration) => declaration.path);
}

/** True when any declared lock equals `path` or sits beneath it as a dotted suffix. */
export function hasLockedDescendant(path: string, lockedPrefixes: readonly string[]): boolean {
  if (path === '') {
    return lockedPrefixes.length > 0;
  }
  for (const prefix of lockedPrefixes) {
    if (prefix === path || prefix.startsWith(`${path}.`)) {
      return true;
    }
  }
  return false;
}

/** True when `path` equals a locked prefix or sits under one (dotted paths). */
export function isPathLocked(path: string, lockedPrefixes: readonly string[]): boolean {
  for (const prefix of lockedPrefixes) {
    if (path === prefix) {
      return true;
    }
    if (path.startsWith(`${prefix}.`)) {
      return true;
    }
  }
  return false;
}

/** Fails closed when override violations exist and strict mode is enabled (default). */
export function enforceLocked(
  effective: unknown,
  violations: readonly LockedKeyViolation[],
  strict = true,
): Result<unknown, ReturnType<typeof appError>> {
  if (strict && violations.length > 0) {
    return err(
      appError('forbidden', 'Effective configuration violates locked key policy', {
        violationCount: violations.length,
      }),
    );
  }
  return ok(effective);
}
