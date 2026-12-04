// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import type { EcosystemItemKind, EcosystemManifestEntry } from '@ambrosio/schemas';

import { buildLockfile, computeDrift } from './drift';
import type { EcosystemScanItem } from './scan-model';

function entry<K extends EcosystemItemKind>(
  partial: Partial<EcosystemManifestEntry> & Pick<EcosystemManifestEntry, 'path'> & { kind: K },
): EcosystemManifestEntry & { kind: K } {
  return {
    tool: 'cursor',
    scope: 'global',
    owner: 'me',
    bytes: 100,
    alwaysOnTokens: 0,
    onDemandTokens: 0,
    duplicateGroup: null,
    mcpWriteTools: null,
    lastModified: '2026-09-01',
    decision: null,
    ...partial,
  };
}

function item(
  partial: Omit<Partial<EcosystemScanItem>, 'entry'> &
    Pick<EcosystemScanItem, 'entry' | 'contentHash'> & { content?: string },
): EcosystemScanItem {
  return {
    trackedInGit: false,
    lastUsedAt: null,
    ...partial,
  } as EcosystemScanItem;
}

describe('computeDrift', () => {
  it('reports added skills and MCP servers, removed rules, and empty drift when unchanged', () => {
    const baselineItems = [
      item({
        entry: entry({ path: 'rules/keep.mdc', kind: 'rule' }),
        contentHash: 'r1',
        content: 'rule body',
      }),
    ];
    const lockResult = buildLockfile(baselineItems);
    expect(lockResult.ok).toBe(true);
    if (!lockResult.ok) {
      return;
    }
    const lock = lockResult.value;

    const nextItems = [
      item({
        entry: entry({ path: 'skills/new/SKILL.md', kind: 'skill' }),
        contentHash: 's1',
        content: 'skill body here',
      }),
      item({
        entry: entry({ path: 'mcp/new.json', kind: 'mcp-server' }),
        contentHash: 'm1',
      }),
    ];
    const currentResult = buildLockfile(nextItems);
    expect(currentResult.ok).toBe(true);
    if (!currentResult.ok) {
      return;
    }
    const current = currentResult.value;
    const drift = computeDrift(lock, current);

    expect(drift.added.map((row) => row.kind).sort()).toEqual(['mcp-server', 'skill']);
    expect(drift.removed.map((row) => row.path)).toEqual(['rules/keep.mdc']);
    expect(drift.highlights.newSkills).toHaveLength(1);
    expect(drift.highlights.newMcpServers).toHaveLength(1);
    expect(drift.highlights.newRules).toHaveLength(0);

    const identical = computeDrift(lock, lock);
    expect(identical.added).toEqual([]);
    expect(identical.removed).toEqual([]);
    expect(identical.changed).toEqual([]);
  });

  it('marks changed entries when the content hash differs', () => {
    const beforeResult = buildLockfile([
      item({
        entry: entry({ path: 'rules/x.mdc', kind: 'rule' }),
        contentHash: 'v1',
        content: 'version one',
      }),
    ]);
    expect(beforeResult.ok).toBe(true);
    if (!beforeResult.ok) {
      return;
    }
    const afterResult = buildLockfile([
      item({
        entry: entry({ path: 'rules/x.mdc', kind: 'rule' }),
        contentHash: 'v2',
        content: 'version two longer',
      }),
    ]);
    expect(afterResult.ok).toBe(true);
    if (!afterResult.ok) {
      return;
    }
    const drift = computeDrift(beforeResult.value, afterResult.value);
    expect(drift.changed.map((row) => row.path)).toEqual(['rules/x.mdc']);
    expect(drift.changed[0]?.contentHash).toBe('v2');
  });

  it('rejects duplicate lock entry keys', () => {
    const duplicateItems = [
      item({
        entry: entry({ path: 'same/path', kind: 'rule', tool: 'cursor', scope: 'global' }),
        contentHash: 'a',
        content: 'one',
      }),
      item({
        entry: entry({ path: 'same/path', kind: 'skill', tool: 'cursor', scope: 'global' }),
        contentHash: 'b',
        content: 'two',
      }),
    ];
    const result = buildLockfile(duplicateItems);
    expect(result.ok).toBe(false);
  });
});
