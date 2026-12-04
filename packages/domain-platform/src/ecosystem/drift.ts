// SPDX-License-Identifier: Apache-2.0
// Lockfile baseline and drift detection for weekly digest highlights.

import { appError, type AppError, type Result, err, ok } from '@ambrosio/kernel';
import type { EcosystemItemKind } from '@ambrosio/schemas';

import { compareEcosystemPath, estimateItemTokens, type EcosystemScanItem } from './scan-model';

export interface EcosystemLockEntry {
  readonly path: string;
  readonly kind: EcosystemItemKind;
  readonly tool: EcosystemScanItem['entry']['tool'];
  readonly scope: EcosystemScanItem['entry']['scope'];
  readonly contentHash: string;
  readonly alwaysOnTokens: number;
  readonly onDemandTokens: number;
}

export interface EcosystemLock {
  readonly entries: Record<string, EcosystemLockEntry>;
}

export interface DriftEntry {
  readonly key: string;
  readonly path: string;
  readonly tool: EcosystemLockEntry['tool'];
  readonly scope: EcosystemLockEntry['scope'];
  readonly kind: EcosystemItemKind;
  readonly contentHash: string;
  readonly alwaysOnTokens: number;
  readonly onDemandTokens: number;
}

export interface EcosystemDrift {
  readonly added: readonly DriftEntry[];
  readonly removed: readonly DriftEntry[];
  readonly changed: readonly DriftEntry[];
  readonly highlights: {
    readonly newSkills: readonly DriftEntry[];
    readonly newMcpServers: readonly DriftEntry[];
    readonly newRules: readonly DriftEntry[];
  };
}

export function lockEntryKey(item: EcosystemScanItem): string {
  return `${item.entry.tool}::${item.entry.scope}::${item.entry.path}`;
}

function lockEntryFromItem(item: EcosystemScanItem): EcosystemLockEntry {
  const tokens = estimateItemTokens(item);
  return {
    path: item.entry.path,
    kind: item.entry.kind,
    tool: item.entry.tool,
    scope: item.entry.scope,
    contentHash: item.contentHash,
    alwaysOnTokens: tokens.alwaysOnTokens,
    onDemandTokens: tokens.onDemandTokens,
  };
}

export function buildLockfile(
  items: readonly EcosystemScanItem[],
): Result<EcosystemLock, AppError> {
  const entries: Record<string, EcosystemLockEntry> = {};
  const sortedItems = [...items].sort((left, right) =>
    compareEcosystemPath(lockEntryKey(left), lockEntryKey(right)),
  );
  for (const item of sortedItems) {
    const key = lockEntryKey(item);
    if (Object.hasOwn(entries, key)) {
      return err(appError('validation_failed', 'duplicate lock entry key'));
    }
    entries[key] = lockEntryFromItem(item);
  }
  return ok({ entries });
}

function driftEntryFromLock(key: string, entry: EcosystemLockEntry): DriftEntry {
  return {
    key,
    path: entry.path,
    tool: entry.tool,
    scope: entry.scope,
    kind: entry.kind,
    contentHash: entry.contentHash,
    alwaysOnTokens: entry.alwaysOnTokens,
    onDemandTokens: entry.onDemandTokens,
  };
}

function sortDriftEntries(entries: readonly DriftEntry[]): DriftEntry[] {
  return [...entries].sort((left, right) => compareEcosystemPath(left.path, right.path));
}

function entryChanged(previous: EcosystemLockEntry, current: EcosystemLockEntry): boolean {
  return (
    previous.contentHash !== current.contentHash ||
    previous.alwaysOnTokens !== current.alwaysOnTokens ||
    previous.onDemandTokens !== current.onDemandTokens
  );
}

export function computeDrift(lock: EcosystemLock, current: EcosystemLock): EcosystemDrift {
  const added: DriftEntry[] = [];
  const removed: DriftEntry[] = [];
  const changed: DriftEntry[] = [];

  const lockKeys = new Set(Object.keys(lock.entries));
  const currentKeys = new Set(Object.keys(current.entries));

  for (const key of currentKeys) {
    if (!lockKeys.has(key)) {
      const entry = current.entries[key];
      if (entry !== undefined) {
        added.push(driftEntryFromLock(key, entry));
      }
    }
  }

  for (const key of lockKeys) {
    if (!currentKeys.has(key)) {
      const entry = lock.entries[key];
      if (entry !== undefined) {
        removed.push(driftEntryFromLock(key, entry));
      }
    }
  }

  for (const key of currentKeys) {
    if (!lockKeys.has(key)) {
      continue;
    }
    const previous = lock.entries[key];
    const next = current.entries[key];
    if (previous === undefined || next === undefined) {
      continue;
    }
    if (entryChanged(previous, next)) {
      changed.push(driftEntryFromLock(key, next));
    }
  }

  const sortedAdded = sortDriftEntries(added);
  const highlights = {
    newSkills: sortedAdded.filter((entry) => entry.kind === 'skill'),
    newMcpServers: sortedAdded.filter((entry) => entry.kind === 'mcp-server'),
    newRules: sortedAdded.filter((entry) => entry.kind === 'rule'),
  };

  return {
    added: sortedAdded,
    removed: sortDriftEntries(removed),
    changed: sortDriftEntries(changed),
    highlights,
  };
}
