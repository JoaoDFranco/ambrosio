// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { addDays, toIso } from '@ambrosio/kernel';
import type { EcosystemItemKind, EcosystemManifestEntry } from '@ambrosio/schemas';

import {
  buildScanReport,
  compareMeasures,
  serialiseScanReport,
  type EcosystemMeasures,
} from './report';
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

describe('buildScanReport unused tracking', () => {
  const now = new Date('2026-10-30T12:00:00.000Z');

  it('lists items unused for 30 days or more, excludes 29 days, and marks unknown usage separately', () => {
    const stale = item({
      entry: entry({ path: 'stale', kind: 'skill' }),
      contentHash: 's1',
      lastUsedAt: toIso(addDays(now, -30)),
    });
    const recent = item({
      entry: entry({ path: 'recent', kind: 'skill' }),
      contentHash: 's2',
      lastUsedAt: toIso(addDays(now, -29)),
    });
    const unknown = item({
      entry: entry({ path: 'unknown', kind: 'skill' }),
      contentHash: 's3',
      lastUsedAt: null,
    });
    const unparseable = item({
      entry: entry({ path: 'bad-ts', kind: 'skill' }),
      contentHash: 's4',
      lastUsedAt: 'not-an-iso-timestamp',
    });

    const report = buildScanReport([stale, recent, unknown, unparseable], now, 30);
    expect(report.unused.map((row) => row.path)).toEqual(['stale']);
    expect([...report.usageUnknownPaths].sort()).toEqual(['bad-ts', 'unknown']);
  });
});

describe('buildScanReport MCP and measures', () => {
  const now = new Date('2026-10-30T12:00:00.000Z');

  it('flags MCP servers with write or unknown tools and counts measures', () => {
    const rule = item({
      entry: entry({ path: 'r1', kind: 'rule' }),
      contentHash: 'r1',
      content: '1234',
      alwaysApply: true,
      lastUsedAt: null,
    });
    const skill = item({
      entry: entry({ path: 'sk1', kind: 'skill' }),
      contentHash: 'sk1',
      content: '12345678',
      lastUsedAt: null,
    });
    const mcpWrite = item({
      entry: entry({ path: 'mcp-write', kind: 'mcp-server' }),
      contentHash: 'm1',
      mcpTools: [
        { name: 'read_tool', capability: 'read' },
        { name: 'write_tool', capability: 'write' },
      ],
      lastUsedAt: null,
    });
    const mcpUnknown = item({
      entry: entry({ path: 'mcp-unknown', kind: 'mcp-server' }),
      contentHash: 'm2',
      mcpTools: [{ name: 'mystery', capability: 'unknown' }],
      lastUsedAt: null,
    });
    const dupA = item({
      entry: entry({ path: 'a/dup', kind: 'rule' }),
      contentHash: 'dup',
      content: 'same',
      alwaysApply: true,
      lastUsedAt: null,
    });
    const dupB = item({
      entry: entry({ path: 'b/dup', kind: 'rule' }),
      contentHash: 'dup',
      content: 'same',
      alwaysApply: true,
      lastUsedAt: null,
    });

    const report = buildScanReport([rule, skill, mcpWrite, mcpUnknown, dupA, dupB], now, 30);
    expect(report.mcpWriteServers.map((row) => row.path).sort()).toEqual([
      'mcp-unknown',
      'mcp-write',
    ]);
    expect(report.measures).toEqual({
      alwaysOnTokens: 3,
      ruleCount: 3,
      skillCount: 1,
      mcpServerCount: 2,
      exposedToolCount: 3,
      duplicateCount: 1,
    });
  });

  it('lists MCP servers whose tool capabilities are unknown when mcpTools is missing', () => {
    const unreadable = item({
      entry: entry({ path: 'mcp/unlisted', kind: 'mcp-server' }),
      contentHash: 'u1',
      lastUsedAt: null,
    });
    const report = buildScanReport([unreadable], now, 30);
    expect(report.mcpToolsUnknownPaths).toEqual(['mcp/unlisted']);
    expect(report.mcpWriteServers).toEqual([
      { path: 'mcp/unlisted', writeToolCount: 0, writeToolNames: [] },
    ]);
  });
});

describe('serialiseScanReport redaction', () => {
  const now = new Date('2026-10-30T12:00:00.000Z');

  it('exposes environment names only and never serialises secret values from fixtures', () => {
    const envItem = item({
      entry: entry({ path: 'OPENAI_API_KEY', kind: 'env-name' }),
      contentHash: 'env',
      lastUsedAt: null,
    });
    const leakyRule = item({
      entry: entry({ path: '~/.cursor/rules/keys.mdc', kind: 'rule' }),
      contentHash: 'rule',
      content: 'export OPENAI_API_KEY=sk-fake-token-value',
      lastUsedAt: null,
    });
    const report = buildScanReport([envItem, leakyRule], now, 30);
    const serialised = serialiseScanReport(report);
    expect(serialised).toContain('OPENAI_API_KEY');
    expect(serialised).not.toContain('sk-fake-token-value');
    expect(serialised).not.toMatch(/"value"\s*:/);
  });
});

describe('compareMeasures', () => {
  it('returns per-measure deltas between before and after snapshots', () => {
    const before: EcosystemMeasures = {
      alwaysOnTokens: 10,
      ruleCount: 2,
      skillCount: 1,
      mcpServerCount: 1,
      exposedToolCount: 3,
      duplicateCount: 1,
    };
    const after: EcosystemMeasures = {
      alwaysOnTokens: 7,
      ruleCount: 1,
      skillCount: 2,
      mcpServerCount: 2,
      exposedToolCount: 4,
      duplicateCount: 0,
    };
    expect(compareMeasures(before, after)).toEqual({
      alwaysOnTokens: -3,
      ruleCount: -1,
      skillCount: 1,
      mcpServerCount: 1,
      exposedToolCount: 1,
      duplicateCount: -1,
    });
  });
});

describe('token split in report items', () => {
  const now = new Date('2026-10-30T12:00:00.000Z');

  it('stores always-on and on-demand estimates separately on each item row', () => {
    const rule = item({
      entry: entry({ path: 'rule', kind: 'rule' }),
      contentHash: 'r',
      content: '12345678',
      alwaysApply: true,
      lastUsedAt: null,
    });
    const skill = item({
      entry: entry({ path: 'skill', kind: 'skill' }),
      contentHash: 's',
      content: '1234567890123456',
      lastUsedAt: null,
    });
    const report = buildScanReport([rule, skill], now, 30);
    expect(report.items).toEqual([
      { path: 'rule', alwaysOnTokens: 2, onDemandTokens: 0, duplicateGroup: null },
      { path: 'skill', alwaysOnTokens: 0, onDemandTokens: 4, duplicateGroup: null },
    ]);
  });
});
