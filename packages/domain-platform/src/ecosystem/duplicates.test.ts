// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import type { EcosystemItemKind, EcosystemManifestEntry } from '@ambrosio/schemas';

import { findDuplicateGroups, SHINGLE_SIZE } from './duplicates';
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

describe('findDuplicateGroups', () => {
  it('groups identical content hashes with deterministic id dg_1', () => {
    const shared = item({
      entry: entry({ path: 'b/path', kind: 'skill' }),
      contentHash: 'same',
      content: 'alpha beta gamma',
    });
    const twin = item({
      entry: entry({ path: 'a/path', kind: 'skill' }),
      contentHash: 'same',
      content: 'different body',
    });
    const groups = findDuplicateGroups([shared, twin]);
    expect(groups).toEqual([{ id: 'dg_1', paths: ['a/path', 'b/path'] }]);
  });

  it('joins near-duplicate rules transitively when middle pairs meet the threshold', () => {
    const wordsA =
      'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi';
    const wordsB =
      'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma';
    const wordsC =
      'theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon phi chi psi omega extra';
    const ruleA = item({
      entry: entry({ path: 'rules/a.mdc', kind: 'rule' }),
      contentHash: 'ha',
      content: wordsA,
    });
    const ruleB = item({
      entry: entry({ path: 'rules/b.mdc', kind: 'rule' }),
      contentHash: 'hb',
      content: wordsB,
    });
    const ruleC = item({
      entry: entry({ path: 'rules/c.mdc', kind: 'rule' }),
      contentHash: 'hc',
      content: wordsC,
    });
    const skill = item({
      entry: entry({ path: 'skills/x/SKILL.md', kind: 'skill' }),
      contentHash: 'hs',
      content: wordsA,
    });

    const groups = findDuplicateGroups([ruleA, ruleB, ruleC, skill], {
      shingleSize: SHINGLE_SIZE,
      threshold: 0.35,
    });
    expect(groups).toHaveLength(1);
    expect(groups[0]?.paths).toEqual(['rules/a.mdc', 'rules/b.mdc', 'rules/c.mdc']);
  });

  it('groups near-duplicate rules at the default similarity threshold', () => {
    const sharedBody =
      'alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau upsilon phi chi psi omega';
    const ruleA = item({
      entry: entry({ path: 'rules/a.mdc', kind: 'rule' }),
      contentHash: 'ha',
      content: sharedBody,
    });
    const ruleB = item({
      entry: entry({ path: 'rules/b.mdc', kind: 'rule' }),
      contentHash: 'hb',
      content: sharedBody,
    });
    const groups = findDuplicateGroups([ruleA, ruleB]);
    expect(groups).toEqual([{ id: 'dg_1', paths: ['rules/a.mdc', 'rules/b.mdc'] }]);
  });

  it('leaves singletons without a duplicate group', () => {
    const alone = item({
      entry: entry({ path: 'solo.md', kind: 'rule' }),
      contentHash: 'only',
      content: 'unique content here',
    });
    expect(findDuplicateGroups([alone])).toEqual([]);
  });

  it('does not group short distinct rules that share no shingles', () => {
    const shortA = item({
      entry: entry({ path: 'rules/a.mdc', kind: 'rule' }),
      contentHash: 'ha',
      content: 'one two',
    });
    const shortB = item({
      entry: entry({ path: 'rules/b.mdc', kind: 'rule' }),
      contentHash: 'hb',
      content: 'four five',
    });
    expect(findDuplicateGroups([shortA, shortB])).toEqual([]);
  });
});
