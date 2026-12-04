// SPDX-License-Identifier: Apache-2.0
// Duplicate groups by content hash and near-duplicate shingle similarity.

import { compareEcosystemPath, ecosystemItemContent, type EcosystemScanItem } from './scan-model';
import { lockEntryKey } from './drift';

export const SHINGLE_SIZE = 3;
// Default chosen: three-word shingles balance short rules against false positives.

export const NEAR_DUPLICATE_THRESHOLD = 0.85;
// Default chosen: high overlap before treating near-duplicates as the same group.

export interface DuplicateGroup {
  readonly id: string;
  readonly paths: readonly string[];
}

export interface FindDuplicateGroupsOptions {
  readonly shingleSize?: number;
  readonly threshold?: number;
}

class UnionFind {
  private readonly parent = new Map<string, string>();

  find(path: string): string {
    const existing = this.parent.get(path);
    if (existing === undefined) {
      this.parent.set(path, path);
      return path;
    }
    if (existing !== path) {
      const root = this.find(existing);
      this.parent.set(path, root);
      return root;
    }
    return path;
  }

  union(a: string, b: string): void {
    const rootA = this.find(a);
    const rootB = this.find(b);
    if (rootA !== rootB) {
      this.parent.set(rootB, rootA);
    }
  }

  components(paths: readonly string[]): Map<string, string[]> {
    const groups = new Map<string, string[]>();
    for (const path of paths) {
      const root = this.find(path);
      const list = groups.get(root);
      if (list === undefined) {
        groups.set(root, [path]);
      } else {
        list.push(path);
      }
    }
    return groups;
  }
}

function normaliseWords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .split(/\s+/)
    .filter((word) => word.length > 0);
}

function shingles(words: readonly string[], size: number): Set<string> {
  const result = new Set<string>();
  if (words.length < size) {
    return result;
  }
  for (let index = 0; index <= words.length - size; index += 1) {
    result.add(words.slice(index, index + size).join(' '));
  }
  return result;
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) {
    return 0;
  }
  let intersection = 0;
  for (const value of a) {
    if (b.has(value)) {
      intersection += 1;
    }
  }
  const union = a.size + b.size - intersection;
  return intersection / union;
}

function nearDuplicateShingles(
  leftShingles: Set<string> | undefined,
  rightShingles: Set<string> | undefined,
  threshold: number,
): boolean {
  if (leftShingles === undefined || rightShingles === undefined) {
    return false;
  }
  if (leftShingles.size === 0 || rightShingles.size === 0) {
    return false;
  }
  return jaccardSimilarity(leftShingles, rightShingles) >= threshold;
}

function shingleSetForItem(item: EcosystemScanItem, shingleSize: number): Set<string> | undefined {
  const content = ecosystemItemContent(item);
  if (content.length === 0) {
    return undefined;
  }
  return shingles(normaliseWords(content), shingleSize);
}

export function findDuplicateGroups(
  items: readonly EcosystemScanItem[],
  options?: FindDuplicateGroupsOptions,
): readonly DuplicateGroup[] {
  const shingleSize = options?.shingleSize ?? SHINGLE_SIZE;
  const threshold = options?.threshold ?? NEAR_DUPLICATE_THRESHOLD;
  const itemKeys = items.map((item) => lockEntryKey(item));
  const uf = new UnionFind();

  const byHash = new Map<string, EcosystemScanItem[]>();
  for (const item of items) {
    const bucket = byHash.get(item.contentHash);
    if (bucket === undefined) {
      byHash.set(item.contentHash, [item]);
    } else {
      bucket.push(item);
    }
  }

  for (const bucket of byHash.values()) {
    if (bucket.length < 2) {
      continue;
    }
    const anchorKey = bucket[0] !== undefined ? lockEntryKey(bucket[0]) : undefined;
    if (anchorKey === undefined) {
      continue;
    }
    for (let index = 1; index < bucket.length; index += 1) {
      const member = bucket[index];
      if (member !== undefined) {
        uf.union(anchorKey, lockEntryKey(member));
      }
    }
  }

  const shinglesByKey = new Map<string, Set<string>>();
  for (const item of items) {
    const set = shingleSetForItem(item, shingleSize);
    if (set !== undefined) {
      shinglesByKey.set(lockEntryKey(item), set);
    }
  }

  for (let leftIndex = 0; leftIndex < items.length; leftIndex += 1) {
    for (let rightIndex = leftIndex + 1; rightIndex < items.length; rightIndex += 1) {
      const left = items[leftIndex];
      const right = items[rightIndex];
      if (left === undefined || right === undefined) {
        continue;
      }
      if (left.entry.kind !== right.entry.kind) {
        continue;
      }
      if (
        nearDuplicateShingles(
          shinglesByKey.get(lockEntryKey(left)),
          shinglesByKey.get(lockEntryKey(right)),
          threshold,
        )
      ) {
        uf.union(lockEntryKey(left), lockEntryKey(right));
      }
    }
  }

  const components = uf.components(itemKeys);
  const pathByKey = new Map(items.map((item) => [lockEntryKey(item), item.entry.path] as const));
  const multiMember = [...components.values()].filter((members) => members.length >= 2);
  multiMember.sort((left, right) => {
    const leftMin =
      [...left].map((key) => pathByKey.get(key) ?? key).sort(compareEcosystemPath)[0] ?? '';
    const rightMin =
      [...right].map((key) => pathByKey.get(key) ?? key).sort(compareEcosystemPath)[0] ?? '';
    return compareEcosystemPath(leftMin, rightMin);
  });

  return multiMember.map((members, index) => {
    const sortedPaths = [...members]
      .map((key) => pathByKey.get(key) ?? key)
      .sort(compareEcosystemPath);
    return { id: `dg_${index + 1}`, paths: sortedPaths };
  });
}

export function duplicateGroupByPath(
  groups: readonly DuplicateGroup[],
): ReadonlyMap<string, string> {
  const map = new Map<string, string>();
  for (const group of groups) {
    for (const path of group.paths) {
      map.set(path, group.id);
    }
  }
  return map;
}
