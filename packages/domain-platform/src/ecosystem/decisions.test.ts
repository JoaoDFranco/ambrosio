// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import type { EcosystemItemKind, EcosystemManifestEntry } from '@ambrosio/schemas';

import { planApply, validateDecision, type ApplyOperation, type DecisionInput } from './decisions';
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

function operationKinds(operations: readonly ApplyOperation[]): string[] {
  return operations.map((operation) => operation.kind);
}

describe('planApply archive moves', () => {
  it('turns remove and archive decisions into archive moves with inverses and never emits delete', () => {
    const removeTarget = item({
      entry: entry({ path: '~/.cursor/skills/old/SKILL.md', kind: 'skill' }),
      contentHash: 'x',
    });
    const archiveTarget = item({
      entry: entry({ path: '~/.cursor/rules/legacy.mdc', kind: 'rule' }),
      contentHash: 'y',
    });
    const decisions = new Map<string, DecisionInput>([
      [removeTarget.entry.path, { decision: 'remove' }],
      [archiveTarget.entry.path, { decision: 'archive' }],
    ]);

    const plan = planApply([removeTarget, archiveTarget], decisions, '2026-10-30');
    expect(plan.ok).toBe(true);
    if (!plan.ok) {
      return;
    }
    expect(operationKinds(plan.value.operations)).toEqual(['move', 'move']);
    for (const operation of plan.value.operations) {
      if (operation.kind !== 'move') {
        throw new Error('expected move operation');
      }
      expect(operation.to).toBe(
        `~/.ambrosio/archive/2026-10-30/${operation.from.startsWith('~/') ? operation.from.slice(2) : operation.from}`,
      );
      expect(operation.inverse.from).toBe(operation.to);
      expect(operation.inverse.to).toBe(operation.from);
    }
    expect(plan.value.operations.every((operation) => operation.kind === 'move')).toBe(true);
  });
});

describe('planApply repository ownership', () => {
  it('emits draft_repo_pr for repository-owned items instead of file moves', () => {
    const repoTracked = item({
      entry: entry({ path: 'repo/.cursor/rules/team.mdc', kind: 'rule', owner: 'repo' }),
      contentHash: 'r1',
      trackedInGit: true,
    });
    const decisions = new Map<string, DecisionInput>([
      [repoTracked.entry.path, { decision: 'remove' }],
    ]);
    const plan = planApply([repoTracked], decisions, '2026-10-30');
    expect(plan.ok).toBe(true);
    if (!plan.ok) {
      return;
    }
    expect(plan.value.operations[0]?.kind).toBe('draft_repo_pr');
  });

  it('emits draft_repo_pr when owner is repo even if trackedInGit is false', () => {
    const repoOwner = item({
      entry: entry({ path: 'repo/AGENTS.md', kind: 'guidance', owner: 'repo' }),
      contentHash: 'r2',
      trackedInGit: false,
    });
    const decisions = new Map<string, DecisionInput>([
      [repoOwner.entry.path, { decision: 'archive' }],
    ]);
    const plan = planApply([repoOwner], decisions, '2026-10-30');
    expect(plan.ok).toBe(true);
    if (!plan.ok) {
      return;
    }
    expect(plan.value.operations[0]?.kind).toBe('draft_repo_pr');
  });
});

describe('validateDecision failures', () => {
  it('rejects merge without a same-group target and paths with parent segments', () => {
    const left = item({
      entry: entry({ path: 'dup/a', kind: 'rule' }),
      contentHash: 'same',
      content: 'shared words for shingles here',
    });
    const right = item({
      entry: entry({ path: 'dup/b', kind: 'rule' }),
      contentHash: 'same',
      content: 'shared words for shingles here',
    });
    const outsider = item({
      entry: entry({ path: 'other/c', kind: 'rule' }),
      contentHash: 'other',
      content: 'totally different content',
    });
    const items = [left, right, outsider];
    const groups = new Map<string, string>([
      [left.entry.path, 'dg_1'],
      [right.entry.path, 'dg_1'],
    ]);
    const paths = new Set(items.map((row) => row.entry.path));
    const decisions = new Map<string, DecisionInput>();

    const badMerge = validateDecision(
      left,
      { decision: 'merge', mergeInto: outsider.entry.path },
      { duplicateGroups: groups, knownPaths: paths, decisions },
    );
    expect(badMerge.ok).toBe(false);

    const badPath = item({
      entry: entry({ path: '../escape', kind: 'skill' }),
      contentHash: 'bad',
    });
    const badPathResult = validateDecision(
      badPath,
      { decision: 'remove' },
      {
        duplicateGroups: new Map(),
        knownPaths: new Set([badPath.entry.path]),
        decisions: new Map(),
      },
    );
    expect(badPathResult.ok).toBe(false);

    const plan = planApply(
      [badPath],
      new Map([[badPath.entry.path, { decision: 'remove' }]]),
      '2026-10-30',
    );
    expect(plan.ok).toBe(false);
  });

  it('rejects mutual merge decisions and invalid archive dates', () => {
    const keep = item({
      entry: entry({ path: 'dup/a', kind: 'rule' }),
      contentHash: 'same',
      content: 'shared words for shingles here',
    });
    const mergeTarget = item({
      entry: entry({ path: 'dup/b', kind: 'rule' }),
      contentHash: 'same',
      content: 'shared words for shingles here',
    });
    const groups = new Map<string, string>([
      [keep.entry.path, 'dg_1'],
      [mergeTarget.entry.path, 'dg_1'],
    ]);
    const paths = new Set([keep.entry.path, mergeTarget.entry.path]);
    const decisions = new Map<string, DecisionInput>([
      [keep.entry.path, { decision: 'merge', mergeInto: mergeTarget.entry.path }],
      [mergeTarget.entry.path, { decision: 'merge', mergeInto: keep.entry.path }],
    ]);

    const mutual = validateDecision(keep, decisions.get(keep.entry.path) ?? { decision: 'keep' }, {
      duplicateGroups: groups,
      knownPaths: paths,
      decisions,
    });
    expect(mutual.ok).toBe(false);

    const invalidDatePlan = planApply(
      [keep],
      new Map([[keep.entry.path, { decision: 'remove' }]]),
      '2026-13-40',
    );
    expect(invalidDatePlan.ok).toBe(false);
  });

  it('accepts merge into a kept duplicate and rejects move without destination', () => {
    const keep = item({
      entry: entry({ path: 'dup/a', kind: 'rule' }),
      contentHash: 'same',
      content: 'shared words for shingles here',
    });
    const mergeSource = item({
      entry: entry({ path: 'dup/b', kind: 'rule' }),
      contentHash: 'same',
      content: 'shared words for shingles here',
    });
    const groups = new Map<string, string>([
      [keep.entry.path, 'dg_1'],
      [mergeSource.entry.path, 'dg_1'],
    ]);
    const paths = new Set([keep.entry.path, mergeSource.entry.path]);
    const decisions = new Map<string, DecisionInput>([
      [mergeSource.entry.path, { decision: 'merge', mergeInto: keep.entry.path }],
    ]);

    const mergeOk = validateDecision(
      mergeSource,
      { decision: 'merge', mergeInto: keep.entry.path },
      { duplicateGroups: groups, knownPaths: paths, decisions },
    );
    expect(mergeOk.ok).toBe(true);

    const moveTarget = item({
      entry: entry({ path: '~/.cursor/skills/move-me/SKILL.md', kind: 'skill' }),
      contentHash: 'm',
    });
    const moveBad = validateDecision(
      moveTarget,
      { decision: 'move' },
      {
        duplicateGroups: new Map(),
        knownPaths: new Set([moveTarget.entry.path]),
        decisions: new Map(),
      },
    );
    expect(moveBad.ok).toBe(false);

    const movePlan = planApply(
      [moveTarget],
      new Map([
        [
          moveTarget.entry.path,
          {
            decision: 'move',
            destination: {
              kind: 'pack',
              packRoot: 'packs/handoff',
              relativePath: 'skills/move-me/SKILL.md',
            },
          },
        ],
      ]),
      '2026-10-30',
    );
    expect(movePlan.ok).toBe(true);
    if (!movePlan.ok) {
      return;
    }
    expect(movePlan.value.operations[0]).toMatchObject({
      kind: 'move',
      from: moveTarget.entry.path,
      to: 'packs/handoff/skills/move-me/SKILL.md',
    });
  });

  it('rejects move plans with destinations outside pack root containment', () => {
    const moveTarget = item({
      entry: entry({ path: '~/.cursor/skills/x/SKILL.md', kind: 'skill' }),
      contentHash: 'x',
    });
    const escaped = planApply(
      [moveTarget],
      new Map([
        [
          moveTarget.entry.path,
          {
            decision: 'move',
            destination: {
              kind: 'pack',
              packRoot: 'packs/handoff',
              relativePath: '../outside/SKILL.md',
            },
          },
        ],
      ]),
      '2026-10-30',
    );
    expect(escaped.ok).toBe(false);
  });

  it('rejects decisions for paths that are not in the scan', () => {
    const moveTarget = item({
      entry: entry({ path: '~/.cursor/skills/x/SKILL.md', kind: 'skill' }),
      contentHash: 'x',
    });
    const orphan = planApply(
      [moveTarget],
      new Map([
        [moveTarget.entry.path, { decision: 'remove' }],
        ['~/.cursor/skills/ghost/SKILL.md', { decision: 'remove' }],
      ]),
      '2026-10-30',
    );
    expect(orphan.ok).toBe(false);
  });

  it('maps archive move destinations into dated archive paths', () => {
    const moveTarget = item({
      entry: entry({ path: '~/.cursor/skills/x/SKILL.md', kind: 'skill' }),
      contentHash: 'x',
    });
    const archiveMovePlan = planApply(
      [moveTarget],
      new Map([[moveTarget.entry.path, { decision: 'move', destination: { kind: 'archive' } }]]),
      '2026-10-30',
    );
    expect(archiveMovePlan.ok).toBe(true);
    if (!archiveMovePlan.ok) {
      return;
    }
    expect(archiveMovePlan.value.operations[0]).toMatchObject({
      kind: 'move',
      to: '~/.ambrosio/archive/2026-10-30/.cursor/skills/x/SKILL.md',
    });
  });

  it('rejects invalid move destination shapes at validation time', () => {
    const moveTarget = item({
      entry: entry({ path: '~/.cursor/skills/x/SKILL.md', kind: 'skill' }),
      contentHash: 'x',
    });
    const invalid = validateDecision(
      moveTarget,
      {
        decision: 'move',
        destination: { kind: 'repo', repositoryId: '', path: '.cursor/rules/x.mdc' },
      },
      {
        duplicateGroups: new Map(),
        knownPaths: new Set([moveTarget.entry.path]),
        decisions: new Map(),
      },
    );
    expect(invalid.ok).toBe(false);
  });

  it('rejects legacy absolute path strings as move destinations', () => {
    const moveTarget = item({
      entry: entry({ path: '~/.cursor/skills/x/SKILL.md', kind: 'skill' }),
      contentHash: 'x',
    });
    const escaped = planApply(
      [moveTarget],
      new Map([
        [
          moveTarget.entry.path,
          {
            decision: 'move',
            destination: {
              kind: 'pack',
              packRoot: '/tmp/evil',
              relativePath: 'SKILL.md',
            },
          },
        ],
      ]),
      '2026-10-30',
    );
    expect(escaped.ok).toBe(false);
  });
});
