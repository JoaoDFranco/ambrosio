// SPDX-License-Identifier: Apache-2.0
// Layered pack merge: deep maps, keyed lists, scalar override, locked paths.

import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';
import type { Layer } from '@ambrosio/schemas';

import { layerRank, type LayerInput } from './layers';
import {
  bindingLockPrefixes,
  collectLockedKeys,
  hasLockedDescendant,
  isPathLocked,
  type LockedKeyViolation,
} from './locked';

/** Attribution captured while merging for the explain view. */
export type ProvenanceTrace = {
  readonly value: unknown;
  readonly setBy: {
    readonly layer: Layer;
    readonly packId: string;
    readonly file?: string;
    readonly brainKey?: string;
  };
  readonly overridden: ReadonlyArray<{
    readonly layer: Layer;
    readonly packId: string;
    readonly brainKey?: string;
    readonly value: unknown;
  }>;
  readonly locked: boolean;
};

export type MergeResult = {
  readonly effective: Readonly<unknown>;
  readonly violations: readonly LockedKeyViolation[];
  readonly trace: Readonly<Record<string, ProvenanceTrace>>;
};

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

type Attribution = {
  readonly layer: Layer;
  readonly packId: string;
  readonly file?: string;
  readonly brainKey?: string;
};

type MergeState = {
  /** Locks declared by earlier layers; these reject changes from the current input. */
  readonly bindingPrefixes: readonly string[];
  /** Every accepted lock, used to flag locked paths in the trace. */
  readonly lockedPrefixes: readonly string[];
  readonly violations: LockedKeyViolation[];
  readonly trace: Record<string, ProvenanceTrace>;
  readonly attribution: Attribution;
};

/** Merges pack layers in precedence order; missing layers are omitted from inputs. */
export function mergeLayers(inputs: readonly LayerInput[]): Result<MergeResult, AppError> {
  if (inputs.length === 0) {
    return ok({
      effective: Object.freeze({}),
      violations: Object.freeze([]),
      trace: Object.freeze(emptyTrace()),
    });
  }

  const indexed = inputs.map((input, index) => ({ input, index }));
  indexed.sort((left, right) => {
    const rankDelta = layerRank(left.input.layer) - layerRank(right.input.layer);
    if (rankDelta !== 0) {
      return rankDelta;
    }
    return left.index - right.index;
  });

  const collected = collectLockedKeys(inputs);
  const violations: LockedKeyViolation[] = [...collected.violations];
  const trace = emptyTrace();
  let effective: unknown = {};

  for (const { input } of indexed) {
    const validated = validateLayerConfig(input.config, '');
    if (!validated.ok) {
      return validated;
    }
    const state: MergeState = {
      bindingPrefixes: bindingLockPrefixes(collected.declarations, input.layer),
      lockedPrefixes: collected.prefixes,
      violations,
      trace,
      attribution: {
        layer: input.layer,
        packId: input.packId,
        file: input.file,
        ...(input.brainKey === undefined ? {} : { brainKey: input.brainKey }),
      },
    };
    const merged = mergeOverlay(effective, input.config, '', state);
    if (!merged.ok) {
      return merged;
    }
    effective = merged.value;
  }

  return ok({
    effective: deepFreeze(cloneUnknown(effective)) as Readonly<unknown>,
    violations: Object.freeze(violations.map(freezeViolation)),
    trace: Object.freeze(freezeTrace(trace)),
  });
}

/** Null-prototype map so configuration keys never resolve to inherited members. */
function emptyTrace(): Record<string, ProvenanceTrace> {
  return Object.create(null) as Record<string, ProvenanceTrace>;
}

function freezeViolation(violation: LockedKeyViolation): LockedKeyViolation {
  const base = { path: violation.path, layer: violation.layer, packId: violation.packId };
  if (!Object.hasOwn(violation, 'attemptedValue')) {
    return Object.freeze(base);
  }
  return Object.freeze({
    ...base,
    attemptedValue: deepFreeze(cloneUnknown(violation.attemptedValue)),
  });
}

function freezeTrace(
  trace: Readonly<Record<string, ProvenanceTrace>>,
): Record<string, ProvenanceTrace> {
  const output = emptyTrace();
  for (const path of Object.keys(trace).sort()) {
    const entry = trace[path];
    if (entry === undefined) {
      continue;
    }
    output[path] = Object.freeze({
      value: deepFreeze(cloneUnknown(entry.value)),
      setBy: Object.freeze({ ...entry.setBy }),
      overridden: Object.freeze(
        entry.overridden.map((previous) =>
          Object.freeze({
            layer: previous.layer,
            packId: previous.packId,
            value: deepFreeze(cloneUnknown(previous.value)),
          }),
        ),
      ),
      locked: entry.locked,
    });
  }
  return output;
}

function mergeOverlay(
  base: unknown,
  overlay: unknown,
  path: string,
  state: MergeState,
): Result<unknown, AppError> {
  if (isPlainObject(overlay)) {
    const forbidden = rejectForbiddenKeys(overlay, path);
    if (forbidden !== undefined) {
      return forbidden;
    }
  }

  if (overlay === undefined) {
    return ok(base);
  }

  // A null overlay replaces objects and scalars at this path when no locked descendants remain.
  if (overlay === null && shouldRejectLockedReplacement(path, state)) {
    return keepBaseAgainstLockedDescendants(base, overlay, path, state);
  }

  if (path !== '' && isPathLocked(path, state.bindingPrefixes)) {
    // A path locked by an earlier layer keeps its value, including a missing or null one.
    if (!valuesEqual(base, overlay)) {
      state.violations.push({
        path,
        layer: state.attribution.layer,
        packId: state.attribution.packId,
        attemptedValue: overlay,
      });
    }
    markLocked(path, base, state);
    return ok(base);
  }

  if (base === undefined || base === null) {
    // A null or missing base is treated as absent so higher layers can populate objects.
    if (isPlainObject(overlay)) {
      if (Object.keys(overlay).length === 0) {
        assignTrace(path, overlay, state);
        return ok({});
      }
      return mergeObjects({}, overlay, path, state);
    }
    if (Array.isArray(overlay)) {
      if (overlay.length > 0 && isKeyedArray(overlay)) {
        return mergeKeyedArrays([], overlay, path, state);
      }
      if (shouldRejectLockedReplacement(path, state)) {
        return keepBaseAgainstLockedDescendants(base, overlay, path, state);
      }
      const assigned = assignPath(path, overlay, state);
      if (!assigned.ok) {
        return assigned;
      }
      return ok(cloneUnknown(overlay));
    }
    if (shouldRejectLockedReplacement(path, state)) {
      return keepBaseAgainstLockedDescendants(base, overlay, path, state);
    }
    const assigned = assignPath(path, overlay, state);
    if (!assigned.ok) {
      return assigned;
    }
    return ok(overlay);
  }

  if (isPlainObject(base) && isPlainObject(overlay)) {
    return mergeObjects(base, overlay, path, state);
  }

  if (Array.isArray(base) && Array.isArray(overlay)) {
    if (isKeyedArray(base) && isKeyedArray(overlay)) {
      const keyed = mergeKeyedArrays(base, overlay, path, state);
      if (!keyed.ok) {
        return keyed;
      }
      return ok(keyed.value);
    }
    // Keyless arrays replace the whole list; keyed lists merge item-by-item instead.
    if (shouldRejectLockedReplacement(path, state)) {
      return keepBaseAgainstLockedDescendants(base, overlay, path, state);
    }
    const assigned = assignPath(path, overlay, state);
    if (!assigned.ok) {
      return assigned;
    }
    return ok(cloneUnknown(overlay));
  }

  if (shouldRejectLockedReplacement(path, state)) {
    return keepBaseAgainstLockedDescendants(base, overlay, path, state);
  }

  const assigned = assignPath(path, overlay, state);
  if (!assigned.ok) {
    return assigned;
  }
  return ok(cloneUnknown(overlay));
}

function shouldRejectLockedReplacement(path: string, state: MergeState): boolean {
  return hasLockedDescendant(path, state.bindingPrefixes);
}

function keepBaseAgainstLockedDescendants(
  base: unknown,
  overlay: unknown,
  path: string,
  state: MergeState,
): Result<unknown, AppError> {
  for (const prefix of state.bindingPrefixes) {
    if (path !== '' && prefix !== path && !prefix.startsWith(`${path}.`)) {
      continue;
    }
    const relativePath = lockedPrefixRelative(path, prefix);
    const baseValue = readPath(base, relativePath);
    const attempted = overlayAtLockedAttempt(prefix, path, overlay);
    if (!valuesEqual(baseValue, attempted)) {
      state.violations.push({
        path: prefix,
        layer: state.attribution.layer,
        packId: state.attribution.packId,
        attemptedValue: overlay,
      });
    }
    markLocked(prefix, baseValue, state);
  }
  return ok(base);
}

function overlayAtLockedAttempt(prefix: string, replacePath: string, overlay: unknown): unknown {
  if (replacePath === prefix) {
    return overlay;
  }
  const relative = lockedPrefixRelative(replacePath, prefix);
  if (relative === '') {
    return overlay;
  }
  return readPath(overlay, relative);
}

function lockedPrefixRelative(path: string, prefix: string): string {
  if (path === '') {
    return prefix;
  }
  if (prefix === path) {
    return '';
  }
  return prefix.slice(path.length + 1);
}

function readPath(root: unknown, dottedPath: string): unknown {
  if (dottedPath === '') {
    return root;
  }
  let current: unknown = root;
  for (const segment of dottedPath.split('.')) {
    if (current === null || current === undefined) {
      return undefined;
    }
    if (Array.isArray(current)) {
      if (isKeyedArray(current)) {
        let matched: unknown;
        for (const item of current) {
          if (keyedItemKey(item) === segment) {
            matched = item;
            break;
          }
        }
        current = matched;
        continue;
      }
      const index = Number(segment);
      if (!Number.isInteger(index)) {
        return undefined;
      }
      current = current[index];
      continue;
    }
    if (!isPlainObject(current)) {
      return undefined;
    }
    current = ownValue(current, segment);
  }
  return current;
}

function ownValue(record: Readonly<Record<string, unknown>>, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

function mergeObjects(
  base: Readonly<Record<string, unknown>>,
  overlay: Readonly<Record<string, unknown>>,
  path: string,
  state: MergeState,
): Result<Record<string, unknown>, AppError> {
  const keys = new Set([...Object.keys(base), ...Object.keys(overlay)]);
  const output: Record<string, unknown> = { ...base };
  for (const key of [...keys].sort()) {
    const childPath = path === '' ? key : `${path}.${key}`;
    const merged = mergeOverlay(ownValue(output, key), ownValue(overlay, key), childPath, state);
    if (!merged.ok) {
      return merged;
    }
    if (merged.value === undefined) {
      delete output[key];
    } else {
      output[key] = merged.value;
    }
  }
  return ok(output);
}

function mergeKeyedArrays(
  base: readonly unknown[],
  overlay: readonly unknown[],
  path: string,
  state: MergeState,
): Result<unknown[], AppError> {
  const overlayDuplicate = findDuplicateKeys(overlay, path);
  if (overlayDuplicate !== undefined) {
    return overlayDuplicate;
  }

  const byKey = new Map<string, unknown>();
  const order: string[] = [];

  for (const item of base) {
    const key = keyedItemKey(item);
    if (key === undefined) {
      continue;
    }
    byKey.set(key, item);
    order.push(key);
  }

  for (const item of overlay) {
    const key = keyedItemKey(item);
    if (key === undefined) {
      continue;
    }
    const itemPath = `${path}.${key}`;
    const existing = byKey.get(key);
    if (existing === undefined) {
      const merged = mergeOverlay(undefined, item, itemPath, state);
      if (!merged.ok) {
        return merged;
      }
      if (merged.value === undefined) {
        continue;
      }
      byKey.set(key, merged.value);
      order.push(key);
      continue;
    }
    const merged = mergeOverlay(existing, item, itemPath, state);
    if (!merged.ok) {
      return merged;
    }
    byKey.set(key, merged.value);
  }

  const result: unknown[] = [];
  for (const key of order) {
    result.push(byKey.get(key));
  }
  return ok(result);
}

function assignPath(path: string, value: unknown, state: MergeState): Result<void, AppError> {
  assignTrace(path, value, state);
  return ok(undefined);
}

function assignTrace(path: string, value: unknown, state: MergeState): void {
  if (path === '') {
    return;
  }
  if (isLeafValue(value) || isEmptyContainer(value)) {
    recordTrace(path, value, state);
    return;
  }
  if (Array.isArray(value)) {
    if (isKeyedArray(value)) {
      for (const item of value) {
        const key = keyedItemKey(item);
        if (key === undefined) {
          continue;
        }
        assignTrace(`${path}.${key}`, item, state);
      }
      return;
    }
    for (let index = 0; index < value.length; index += 1) {
      assignTrace(`${path}.${index}`, value[index], state);
    }
    return;
  }
  if (isPlainObject(value)) {
    for (const key of Object.keys(value).sort()) {
      assignTrace(`${path}.${key}`, value[key], state);
    }
  }
}

function recordTrace(path: string, value: unknown, state: MergeState): void {
  const previous = state.trace[path];
  const nextOverridden = previous
    ? [
        ...previous.overridden,
        {
          layer: previous.setBy.layer,
          packId: previous.setBy.packId,
          ...(previous.setBy.brainKey === undefined
            ? {}
            : { brainKey: previous.setBy.brainKey }),
          value: previous.value,
        },
      ]
    : [];

  state.trace[path] = {
    value,
    setBy: {
      layer: state.attribution.layer,
      packId: state.attribution.packId,
      file: state.attribution.file,
      ...(state.attribution.brainKey === undefined
        ? {}
        : { brainKey: state.attribution.brainKey }),
    },
    overridden: Object.freeze(nextOverridden),
    locked: isPathLocked(path, state.lockedPrefixes),
  };
}

function markLocked(path: string, value: unknown, state: MergeState): void {
  const previous = state.trace[path];
  if (previous !== undefined) {
    state.trace[path] = {
      ...previous,
      locked: true,
    };
    return;
  }
  state.trace[path] = {
    value,
    setBy: {
      layer: state.attribution.layer,
      packId: state.attribution.packId,
      file: state.attribution.file,
      ...(state.attribution.brainKey === undefined
        ? {}
        : { brainKey: state.attribution.brainKey }),
    },
    overridden: Object.freeze([]),
    locked: true,
  };
}

function validateLayerConfig(value: unknown, path: string): Result<void, AppError> {
  if (Array.isArray(value)) {
    if (isKeyedArray(value)) {
      const duplicate = findDuplicateKeys(value, path);
      if (duplicate !== undefined) {
        return duplicate;
      }
    }
    for (let index = 0; index < value.length; index += 1) {
      const childPath = path === '' ? String(index) : `${path}.${index}`;
      const nested = validateLayerConfig(value[index], childPath);
      if (!nested.ok) {
        return nested;
      }
    }
    return ok(undefined);
  }
  if (isPlainObject(value)) {
    const forbidden = rejectForbiddenKeys(value, path);
    if (forbidden !== undefined) {
      return forbidden;
    }
    for (const key of Object.keys(value)) {
      const childPath = path === '' ? key : `${path}.${key}`;
      const nested = validateLayerConfig(value[key], childPath);
      if (!nested.ok) {
        return nested;
      }
    }
  }
  return ok(undefined);
}

function isLeafValue(value: unknown): boolean {
  return value === null || typeof value !== 'object';
}

function isEmptyContainer(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.length === 0;
  }
  return isPlainObject(value) && Object.keys(value).length === 0;
}

function rejectForbiddenKeys(
  value: Readonly<Record<string, unknown>>,
  path: string,
): Result<never, AppError> | undefined {
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_KEYS.has(key)) {
      const at = path === '' ? key : `${path}.${key}`;
      return err(
        appError('validation_failed', 'Forbidden object key in pack configuration', { path: at }),
      );
    }
  }
  return undefined;
}

function findDuplicateKeys(
  items: readonly unknown[],
  path: string,
): Result<never, AppError> | undefined {
  const seen = new Set<string>();
  for (const item of items) {
    const key = keyedItemKey(item);
    if (key === undefined) {
      continue;
    }
    if (seen.has(key)) {
      return err(
        appError('validation_failed', 'Duplicate keyed list entry in one layer', {
          path,
          key,
        }),
      );
    }
    seen.add(key);
  }
  return undefined;
}

function keyedItemKey(item: unknown): string | undefined {
  if (!isPlainObject(item)) {
    return undefined;
  }
  const key = item.key;
  return typeof key === 'string' ? key : undefined;
}

function isKeyedArray(value: readonly unknown[]): boolean {
  if (value.length === 0) {
    return true;
  }
  for (const item of value) {
    if (keyedItemKey(item) === undefined) {
      return false;
    }
  }
  return true;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function valuesEqual(left: unknown, right: unknown): boolean {
  if (left === right) {
    return true;
  }
  if (typeof left !== typeof right) {
    return false;
  }
  if (left === null || right === null) {
    return left === right;
  }
  if (Array.isArray(left) && Array.isArray(right)) {
    if (left.length !== right.length) {
      return false;
    }
    for (let index = 0; index < left.length; index += 1) {
      if (!valuesEqual(left[index], right[index])) {
        return false;
      }
    }
    return true;
  }
  if (isPlainObject(left) && isPlainObject(right)) {
    const leftKeys = Object.keys(left).sort();
    const rightKeys = Object.keys(right).sort();
    if (leftKeys.length !== rightKeys.length) {
      return false;
    }
    for (let index = 0; index < leftKeys.length; index += 1) {
      if (leftKeys[index] !== rightKeys[index]) {
        return false;
      }
      const key = leftKeys[index] ?? '';
      if (!valuesEqual(left[key], right[key])) {
        return false;
      }
    }
    return true;
  }
  return false;
}

function cloneUnknown(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => cloneUnknown(entry));
  }
  if (isPlainObject(value)) {
    const output: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      output[key] = cloneUnknown(value[key]);
    }
    return output;
  }
  return value;
}

function deepFreeze<T>(value: T): T {
  if (Array.isArray(value)) {
    for (const entry of value) {
      deepFreeze(entry);
    }
    return Object.freeze(value);
  }
  if (isPlainObject(value)) {
    for (const key of Object.keys(value)) {
      deepFreeze(value[key]);
    }
    return Object.freeze(value);
  }
  return value;
}
