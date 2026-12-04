// SPDX-License-Identifier: Apache-2.0
import { describe, expect, expectTypeOf, it } from 'vitest';

import {
  SUMMARY_WORD_CAP,
  buildFeatureHubSnapshot,
  checkRollingSummary,
  makeChangelogEntry,
  rankAffinity,
  type AffinityRow,
  type FeatureHubSnapshot,
} from './feature-hub-and-affinity';

const snapshot: FeatureHubSnapshot = buildFeatureHubSnapshot({
  projectId: 'p1',
  slug: 'search',
  tickets: [{ key: 'ENG-12', title: 't', status: 'todo' }],
  specs: [{ sha: 'abcdef1234', title: 's' }],
  prs: [{ repoSlug: 'core', number: 7, title: 't', state: 'open' }],
  books: [{ slug: 'b', title: 'B', citedRevisions: [3] }],
  packages: [
    { key: 'pkg-b', tags: ['feature:search'] },
    { key: 'pkg-a', tags: ['feature:search', 'x'] },
    { key: 'pkg-c', tags: ['feature:other'] },
  ],
  summary: null,
});

describe('buildFeatureHubSnapshot', () => {
  it('keeps only packages tagged for the feature, sorted', () => {
    expect(snapshot.packages).toEqual(['pkg-a', 'pkg-b']);
  });
});

describe('makeChangelogEntry', () => {
  it('rejects an unknown kind and an overlong summary', () => {
    const entry = { ref: 'r', summary: 's', recordedAt: '2026-01-01T00:00:00.000Z' };
    expect(makeChangelogEntry({ ...entry, kind: 'nope' }).ok).toBe(false);
    expect(makeChangelogEntry({ ...entry, kind: 'pr_merged', summary: 'x'.repeat(401) }).ok).toBe(
      false,
    );
    expect(makeChangelogEntry({ ...entry, kind: 'pr_merged', summary: 'x'.repeat(400) }).ok).toBe(
      true,
    );
  });
});

describe('checkRollingSummary', () => {
  it('accepts cited sentences of every citation form', () => {
    const text =
      'Search shipped in PR #7. Follow-up tracked in ENG-12. Design at spec@abcdef1 holds. Facts from unit@r3 apply. See core#7.';
    const result = checkRollingSummary(text, snapshot);
    expect(result.ok).toBe(true);
  });

  it('rejects 181 words and accepts 180', () => {
    const filler = (n: number) => Array.from({ length: n - 2 }, () => 'word').join(' ');
    expect(checkRollingSummary(`${filler(SUMMARY_WORD_CAP)} PR #7.`, snapshot).ok).toBe(true);
    const over = checkRollingSummary(`${filler(SUMMARY_WORD_CAP + 1)} PR #7.`, snapshot);
    expect(!over.ok && over.error.code).toBe('validation_failed');
  });

  it('rejects an uncited sentence and lists its index', () => {
    const result = checkRollingSummary('Shipped in PR #7. Nothing cited here.', snapshot);
    expect(!result.ok && result.error.details).toEqual({ uncitedSentences: [1] });
  });

  it('matches repository pull request and ticket keys literally', () => {
    const odd = buildFeatureHubSnapshot({
      projectId: 'p1',
      slug: 'search',
      tickets: [{ key: 'ab-9', title: 't', status: 'todo' }],
      specs: [],
      prs: [{ repoSlug: 'Core.Repo_x', number: 12, title: 't', state: 'open' }],
      books: [],
      packages: [],
      summary: null,
    });
    expect(checkRollingSummary('Merged as Core.Repo_x#12.', odd).ok).toBe(true);
    expect(checkRollingSummary('Tracked in ab-9.', odd).ok).toBe(true);
    expect(checkRollingSummary('Merged as Core.Repo_x#123.', odd).ok).toBe(false);
    expect(checkRollingSummary('Tracked in xab-9.', odd).ok).toBe(false);
  });

  it('rejects a citation to a pull request absent from the hub', () => {
    expect(checkRollingSummary('Shipped in PR #99.', snapshot).ok).toBe(false);
  });
});

describe('rankAffinity', () => {
  const row = (packageKey: string, cleanMerges: number, merges: number): AffinityRow => ({
    repoSlug: 'core',
    packageKey,
    cleanMerges,
    merges,
    verdictsAccepted: 1,
    verdictsTotal: 2,
  });
  const roles = new Map([
    ['a', 'implementer'],
    ['b', 'implementer'],
    ['c', 'implementer'],
    ['r', 'reviewer'],
  ]);

  it('ranks by score and breaks ties by package key', () => {
    const ranked = rankAffinity(
      [row('c', 5, 5), row('b', 1, 5), row('a', 1, 5), row('r', 5, 5)],
      ['core'],
      'implementer',
      roles,
    );
    expect(ranked.map((r) => r.packageKey)).toEqual(['c', 'a', 'b']);
  });

  it('returns at most five and ignores other repos', () => {
    const many = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((k) => row(k, 1, 2));
    const all = new Map(many.map((r) => [r.packageKey, 'sensor']));
    expect(rankAffinity(many, ['core'], 'sensor', all)).toHaveLength(5);
    expect(rankAffinity(many, ['elsewhere'], 'sensor', all)).toHaveLength(0);
  });

  it('computes the documented smoothed score', () => {
    const [top] = rankAffinity([row('a', 3, 8)], ['core'], 'implementer', roles);
    expect(top?.score).toBeCloseTo((4 / 10) * 0.6 + (2 / 4) * 0.4);
  });

  it('has no person field on the affinity row', () => {
    expectTypeOf<keyof AffinityRow>().toEqualTypeOf<
      'repoSlug' | 'packageKey' | 'cleanMerges' | 'merges' | 'verdictsAccepted' | 'verdictsTotal'
    >();
  });
});
