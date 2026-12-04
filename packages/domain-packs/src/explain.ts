// SPDX-License-Identifier: Apache-2.0
// Effective-configuration provenance for the explain view.

import type { Layer } from '@ambrosio/schemas';

import type { MergeResult, ProvenanceTrace } from './merge';

export type ProvenanceEntry = {
  readonly path: string;
  readonly value: unknown;
  readonly setBy: {
    readonly layer: Layer;
    readonly packId: string;
    readonly file?: string;
    /** Present when the value came from a mounted brain. */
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

export type ExplainOptions = {
  /** Maps the pack id of each mounted brain to its brain key. */
  readonly brainKeys?: ReadonlyMap<string, string>;
};

/** Returns one entry per effective leaf, sorted by path. */
export function explainEffective(
  result: MergeResult,
  options: ExplainOptions = {},
): readonly ProvenanceEntry[] {
  const leaves = collectLeafPaths(result.effective, '');
  const entries: ProvenanceEntry[] = [];

  for (const path of leaves) {
    const trace = result.trace[path];
    if (trace === undefined) {
      continue;
    }
    entries.push(toEntry(path, trace, options.brainKeys ?? new Map()));
  }

  entries.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  return Object.freeze(entries);
}

function brainKeyFor(
  layer: Layer,
  packId: string,
  brainKeys: ReadonlyMap<string, string>,
): { readonly brainKey?: string } {
  if (layer !== 'brain') {
    return {};
  }
  const brainKey = brainKeys.get(packId);
  return brainKey === undefined ? {} : { brainKey };
}

function toEntry(
  path: string,
  trace: ProvenanceTrace,
  brainKeys: ReadonlyMap<string, string>,
): ProvenanceEntry {
  const setBy =
    trace.setBy.brainKey === undefined
      ? { ...trace.setBy, ...brainKeyFor(trace.setBy.layer, trace.setBy.packId, brainKeys) }
      : trace.setBy;
  return {
    path,
    value: trace.value,
    setBy,
    overridden: trace.overridden.map((entry) =>
      entry.brainKey === undefined
        ? { ...entry, ...brainKeyFor(entry.layer, entry.packId, brainKeys) }
        : entry,
    ),
    locked: trace.locked,
  };
}

function collectLeafPaths(value: unknown, prefix: string): string[] {
  if (value === null || typeof value !== 'object') {
    return prefix === '' ? [] : [prefix];
  }
  if (Array.isArray(value)) {
    if (value.length === 0) {
      return prefix === '' ? [] : [prefix];
    }
    const keyed = isKeyedArray(value);
    const paths: string[] = [];
    for (let index = 0; index < value.length; index += 1) {
      const item: unknown = value[index];
      let childPrefix: string;
      if (keyed) {
        const key = keyedItemKey(item);
        childPrefix = prefix === '' ? (key ?? String(index)) : `${prefix}.${key ?? String(index)}`;
      } else {
        childPrefix = prefix === '' ? String(index) : `${prefix}.${index}`;
      }
      paths.push(...collectLeafPaths(item, childPrefix));
    }
    return paths;
  }
  const keys = Object.keys(value);
  if (keys.length === 0) {
    return prefix === '' ? [] : [prefix];
  }
  const paths: string[] = [];
  for (const key of keys.sort()) {
    const childPrefix = prefix === '' ? key : `${prefix}.${key}`;
    paths.push(...collectLeafPaths((value as Record<string, unknown>)[key], childPrefix));
  }
  return paths;
}

function keyedItemKey(item: unknown): string | undefined {
  if (item === null || typeof item !== 'object' || Array.isArray(item)) {
    return undefined;
  }
  const key = (item as Record<string, unknown>).key;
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
