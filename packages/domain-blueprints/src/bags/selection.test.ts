// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { hashPayload } from '@ambrosio/kernel';
import type { KnowledgeReference } from '@ambrosio/schemas';

import { bumpReferenceRevision } from './reference';
import {
  DEFAULT_BAG_TOKEN_BUDGET,
  selectReferences,
  type KnowledgeBag,
  type StepSelectionContext,
} from './selection';

const agentKey = 'implementer-backend';
const step: StepSelectionContext = { paths: ['src/main.ts'] };

/** Forty characters of body and an empty pointer list cost eleven tokens. */
const ELEVEN_TOKEN_BODY = 'x'.repeat(40);

function reference(name: string, overrides: Partial<KnowledgeReference> = {}): KnowledgeReference {
  return {
    key: `${agentKey}/ref/${name}@r1`,
    agents: [agentKey],
    layer: 'team',
    kind: 'check',
    body: ELEVEN_TOKEN_BODY,
    pointers: [],
    appliesWhen: { paths: ['**/src/**'] },
    origin: 'human',
    source: { kind: 'manual' },
    status: 'active',
    weight: 0.6,
    usage: { injected: 0, cited: 0 },
    ...overrides,
  };
}

function bagOf(
  references: readonly KnowledgeReference[],
  hiddenKeys?: readonly string[],
): KnowledgeBag {
  return {
    agentKey,
    references,
    ...(hiddenKeys !== undefined ? { hiddenKeys } : {}),
  };
}

function includedKeys(
  references: readonly KnowledgeReference[],
  context: StepSelectionContext = step,
  options: { useCandidates?: boolean; tokenBudget?: number } = {},
): readonly string[] {
  return selectReferences(bagOf(references), context, options).included.map((entry) => entry.key);
}

describe('selectReferences budget', () => {
  it('includes exactly the highest ranked references that fit and sums their tokens', () => {
    const selection = selectReferences(
      bagOf([
        reference('third', { weight: 0.7 }),
        reference('first', { weight: 0.9 }),
        reference('second', { weight: 0.8 }),
      ]),
      step,
      { tokenBudget: 25 },
    );
    expect(selection.included.map((entry) => entry.key)).toEqual([
      `${agentKey}/ref/first@r1`,
      `${agentKey}/ref/second@r1`,
    ]);
    expect(selection.totalTokens).toBe(22);
    expect(selection.included.map((entry) => entry.keyAtRevision)).toEqual([
      `${agentKey}/ref/first@r1`,
      `${agentKey}/ref/second@r1`,
    ]);
  });

  it('skips an oversized reference but still includes smaller lower ranked ones', () => {
    const selection = selectReferences(
      bagOf([
        reference('large', { body: 'x'.repeat(DEFAULT_BAG_TOKEN_BUDGET * 4), weight: 0.9 }),
        reference('small', { weight: 0.5 }),
      ]),
      step,
    );
    expect(selection.included.map((entry) => entry.key)).toEqual([`${agentKey}/ref/small@r1`]);
    expect(selection.totalTokens).toBe(11);
    expect(selection.totalTokens).toBeLessThanOrEqual(DEFAULT_BAG_TOKEN_BUDGET);
  });

  it('lists the revision carried by the key in each manifest entry', () => {
    const selection = selectReferences(
      bagOf([reference('revised', { key: `${agentKey}/ref/revised@r4` })]),
      step,
    );
    expect(selection.included).toEqual([
      {
        key: `${agentKey}/ref/revised@r4`,
        revision: 4,
        keyAtRevision: `${agentKey}/ref/revised@r4`,
      },
    ]);
  });
});

describe('selectReferences ranking', () => {
  it('ranks by relevance before weight', () => {
    const keys = includedKeys(
      [
        reference('heavy', { weight: 0.9 }),
        reference('relevant', {
          weight: 0.1,
          appliesWhen: { paths: ['**/src/**'], labels: ['metrics'] },
        }),
      ],
      { ...step, labels: ['metrics'] },
    );
    expect(keys).toEqual([`${agentKey}/ref/relevant@r1`, `${agentKey}/ref/heavy@r1`]);
  });

  it('ranks by weight when relevance is equal', () => {
    expect(
      includedKeys([
        reference('light', { weight: 0.2 }),
        reference('heavy', { weight: 0.8 }),
        reference('middle', { weight: 0.5 }),
      ]),
    ).toEqual([
      `${agentKey}/ref/heavy@r1`,
      `${agentKey}/ref/middle@r1`,
      `${agentKey}/ref/light@r1`,
    ]);
  });

  it('ranks human origin above mixed above machine origin, and active above candidate', () => {
    expect(
      includedKeys(
        [
          reference('candidate', { status: 'candidate', origin: 'human' }),
          reference('machine', { origin: 'machine' }),
          reference('human', { origin: 'human' }),
          reference('mixed', { origin: 'mixed' }),
        ],
        step,
        { useCandidates: true },
      ),
    ).toEqual([
      `${agentKey}/ref/human@r1`,
      `${agentKey}/ref/mixed@r1`,
      `${agentKey}/ref/machine@r1`,
      `${agentKey}/ref/candidate@r1`,
    ]);
  });

  it('ranks a higher revision first when everything else is equal', () => {
    expect(
      includedKeys([
        reference('alpha', { key: `${agentKey}/ref/alpha@r1` }),
        reference('beta', { key: `${agentKey}/ref/beta@r3` }),
      ]),
    ).toEqual([`${agentKey}/ref/beta@r3`, `${agentKey}/ref/alpha@r1`]);
  });

  it('breaks complete ties by key in code-unit order', () => {
    expect(
      includedKeys([
        reference('zulu'),
        reference('alpha'),
        reference('alpha-two'),
        reference('mike'),
      ]),
    ).toEqual([
      `${agentKey}/ref/alpha-two@r1`,
      `${agentKey}/ref/alpha@r1`,
      `${agentKey}/ref/mike@r1`,
      `${agentKey}/ref/zulu@r1`,
    ]);
  });
});

describe('selectReferences snapshot hash', () => {
  const references = [
    reference('one', { weight: 0.9 }),
    reference('two', { weight: 0.7, key: `${agentKey}/ref/two@r2` }),
    reference('three', { weight: 0.5 }),
  ];

  it('hashes exactly the included keys and revisions', () => {
    const selection = selectReferences(bagOf(references), step, { tokenBudget: 25 });
    expect(selection.included.map((entry) => entry.key)).toEqual([
      `${agentKey}/ref/one@r1`,
      `${agentKey}/ref/two@r2`,
    ]);
    expect(selection.bagSnapshotHash).toBe(
      hashPayload([
        { key: `${agentKey}/ref/one@r1`, revision: 1 },
        { key: `${agentKey}/ref/two@r2`, revision: 2 },
      ]),
    );
  });

  it('produces the same included list and hash for any input order', () => {
    const forward = selectReferences(bagOf(references), step);
    const reversed = selectReferences(bagOf([...references].reverse()), step);
    const rotated = selectReferences(
      bagOf([...references.slice(1), ...references.slice(0, 1)]),
      step,
    );
    expect(reversed.included).toEqual(forward.included);
    expect(rotated.included).toEqual(forward.included);
    expect(reversed.bagSnapshotHash).toBe(forward.bagSnapshotHash);
    expect(rotated.bagSnapshotHash).toBe(forward.bagSnapshotHash);
  });

  it('changes when an included reference is revised or the included set changes', () => {
    const before = selectReferences(bagOf(references), step);
    const revised = selectReferences(
      bagOf(
        references.map((item, index) =>
          index === 0 ? { ...item, key: bumpReferenceRevision(item.key) } : item,
        ),
      ),
      step,
    );
    expect(revised.bagSnapshotHash).not.toBe(before.bagSnapshotHash);

    const smaller = selectReferences(bagOf(references), step, { tokenBudget: 25 });
    expect(smaller.bagSnapshotHash).not.toBe(before.bagSnapshotHash);
  });

  it('ignores references that are not included', () => {
    const base = selectReferences(bagOf(references), step);
    const withExcluded = selectReferences(
      bagOf([
        ...references,
        reference('stale', { status: 'stale' }),
        reference('retired', { status: 'retired' }),
        reference('elsewhere', { agents: ['reviewer-backend'] }),
      ]),
      step,
    );
    expect(withExcluded.bagSnapshotHash).toBe(base.bagSnapshotHash);
  });
});

describe('selectReferences exclusions', () => {
  it('excludes stale, retired and other-agent references', () => {
    expect(
      includedKeys([
        reference('live'),
        reference('stale', { status: 'stale' }),
        reference('retired', { status: 'retired' }),
        reference('elsewhere', { agents: ['reviewer-backend'] }),
      ]),
    ).toEqual([`${agentKey}/ref/live@r1`]);
  });

  it('excludes candidates unless useCandidates is enabled, then marks them unconfirmed', () => {
    const references = [
      reference('active', { status: 'active' }),
      reference('candidate', { status: 'candidate', weight: 0.1 }),
    ];
    expect(includedKeys(references)).toEqual([`${agentKey}/ref/active@r1`]);

    const withCandidates = selectReferences(bagOf(references), step, { useCandidates: true });
    const candidateEntry = withCandidates.included.find((entry) => entry.key.includes('candidate'));
    expect(candidateEntry?.unconfirmed).toBe(true);
    expect(
      withCandidates.included.find((entry) => entry.key.includes('active'))?.unconfirmed,
    ).toBeUndefined();
  });

  it('excludes hidden references', () => {
    const selection = selectReferences(
      bagOf([reference('shown'), reference('hidden')], [`${agentKey}/ref/hidden@r1`]),
      step,
    );
    expect(selection.included.map((entry) => entry.key)).toEqual([`${agentKey}/ref/shown@r1`]);
  });

  it('keeps a hidden reference hidden after its revision changes', () => {
    const hiddenAtR1 = reference('hidden');
    const hiddenKeys = [hiddenAtR1.key];
    const revised = {
      ...hiddenAtR1,
      key: bumpReferenceRevision(bumpReferenceRevision(hiddenAtR1.key)),
    };
    expect(revised.key).toBe(`${agentKey}/ref/hidden@r3`);
    const selection = selectReferences(bagOf([revised, reference('shown')], hiddenKeys), step);
    expect(selection.included.map((entry) => entry.key)).toEqual([`${agentKey}/ref/shown@r1`]);

    const hiddenAtNewerRevision = selectReferences(
      bagOf([hiddenAtR1, reference('shown')], [revised.key]),
      step,
    );
    expect(hiddenAtNewerRevision.included.map((entry) => entry.key)).toEqual([
      `${agentKey}/ref/shown@r1`,
    ]);
  });
});

describe('selectReferences scope', () => {
  it('excludes references whose path globs do not match the step', () => {
    expect(
      includedKeys(
        [
          reference('analytics', { appliesWhen: { paths: ['**/analytics/**'] } }),
          reference('web', { appliesWhen: { paths: ['**/web/**'] } }),
        ],
        { paths: ['src/web/page.ts'] },
      ),
    ).toEqual([`${agentKey}/ref/web@r1`]);
  });

  it('filters on repos, languages, flavours and labels using overlap with the step', () => {
    const scoped = [
      reference('repo', { appliesWhen: { repos: ['acme/api'] } }),
      reference('language', { appliesWhen: { languages: ['kotlin'] } }),
      reference('flavour', { appliesWhen: { flavours: ['batch'] } }),
      reference('label', { appliesWhen: { labels: ['metrics'] } }),
      reference('everywhere', { appliesWhen: {} }),
    ];
    expect(
      includedKeys(scoped, {
        repos: ['acme/api'],
        languages: ['kotlin', 'java'],
        flavours: ['batch'],
        labels: ['metrics'],
      }),
    ).toHaveLength(5);

    expect(
      includedKeys(scoped, {
        repos: ['acme/web'],
        languages: ['typescript'],
        flavours: ['stream'],
        labels: ['docs'],
      }),
    ).toEqual([`${agentKey}/ref/everywhere@r1`]);
  });

  it('excludes a reference with a declared scope when the step supplies no value for it', () => {
    const scoped = [
      reference('repo', { appliesWhen: { repos: ['acme/api'] } }),
      reference('language', { appliesWhen: { languages: ['kotlin'] } }),
      reference('flavour', { appliesWhen: { flavours: ['batch'] } }),
      reference('label', { appliesWhen: { labels: ['metrics'] } }),
      reference('paths', { appliesWhen: { paths: ['**/src/**'] } }),
      reference('everywhere', { appliesWhen: {} }),
    ];
    expect(includedKeys(scoped, {})).toEqual([`${agentKey}/ref/everywhere@r1`]);
  });
});

describe('selectReferences exploration slot', () => {
  const exploration = {
    share: 0.5,
    t: 10,
    workItemId: 'work-1',
    scopeLocked: false,
    highRisk: false,
    outcomesByKey: {},
  } as const;

  it('reserves budget for one exploration pick that greedy selection would have starved', () => {
    const refs = [
      reference('a', { weight: 0.9 }),
      reference('b', { weight: 0.8 }),
      reference('c', { weight: 0.1 }),
    ];
    const greedy = includedKeys(refs, step, { tokenBudget: 22 });
    expect(greedy).toHaveLength(2);
    expect(greedy).not.toContain(refs[2]?.key);
    const selection = selectReferences(bagOf(refs), step, {
      tokenBudget: 22,
      exploration: {
        ...exploration,
        outcomesByKey: {
          [refs[0]?.key ?? '']: 50,
          [refs[1]?.key ?? '']: 50,
          [refs[2]?.key ?? '']: 0,
        },
      },
    });
    expect(selection.included.map((entry) => entry.key)).toContain(refs[2]?.key);
    expect(selection.totalTokens).toBeLessThanOrEqual(22);
  });

  it('selects greedily without a pick when the scope is locked', () => {
    const refs = [reference('a', { weight: 0.9 }), reference('b', { weight: 0.1 })];
    const selection = selectReferences(bagOf(refs), step, {
      tokenBudget: 11,
      exploration: { ...exploration, scopeLocked: true },
    });
    expect(selection.included.map((entry) => entry.key)).toEqual([refs[0]?.key]);
  });
});
