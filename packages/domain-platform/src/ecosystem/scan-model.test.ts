// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import type { EcosystemItemKind, EcosystemManifestEntry } from '@ambrosio/schemas';

import { ALWAYS_ON_KINDS, estimateItemTokens, type EcosystemScanItem } from './scan-model';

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

describe('estimateItemTokens', () => {
  it('classifies always-on guidance separately from on-demand skills and agents', () => {
    const guidance = {
      entry: entry({ path: '~/src/foo/AGENTS.md', kind: 'guidance' }),
      contentHash: 'h1',
      trackedInGit: true,
      lastUsedAt: null,
      content: 'abcd',
    } as EcosystemScanItem;
    const rule = {
      entry: entry({ path: '~/.cursor/rules/style.mdc', kind: 'rule' }),
      contentHash: 'h2',
      trackedInGit: false,
      lastUsedAt: null,
      alwaysApply: true,
      content: 'abcdefgh',
    } as EcosystemScanItem;
    const skill = {
      entry: entry({ path: '~/.cursor/skills/foo/SKILL.md', kind: 'skill' }),
      contentHash: 'h3',
      trackedInGit: false,
      lastUsedAt: null,
      content: 'abcdefghijklmnop',
    } as EcosystemScanItem;
    const agent = {
      entry: entry({ path: '~/.cursor/agents/reviewer.md', kind: 'agent' }),
      contentHash: 'h4',
      trackedInGit: false,
      lastUsedAt: null,
      content: 'abcdefghijklmnopqrst',
    } as EcosystemScanItem;

    expect(ALWAYS_ON_KINDS).toContain('rule');
    expect(ALWAYS_ON_KINDS).toContain('guidance');
    expect(estimateItemTokens(guidance)).toEqual({ alwaysOnTokens: 1, onDemandTokens: 0 });
    expect(estimateItemTokens(rule)).toEqual({ alwaysOnTokens: 2, onDemandTokens: 0 });
    expect(estimateItemTokens(skill)).toEqual({ alwaysOnTokens: 0, onDemandTokens: 4 });
    expect(estimateItemTokens(agent)).toEqual({ alwaysOnTokens: 0, onDemandTokens: 5 });
  });
});
