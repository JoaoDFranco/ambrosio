// SPDX-License-Identifier: Apache-2.0
import {
  compileBookToMarkdown,
  normalizeBookAst,
  parseMarkdownToBook,
} from '@ambrosio/book-compiler';
import { canonicalJson, sha256Hex } from '@ambrosio/kernel';
import { describe, expect, it } from 'vitest';

import {
  TRANSFER_CITATION_PATTERN,
  assignLens,
  compileTransferBookAst,
  formatTransferCitation,
  selectTransferUnits,
  validateTransferDraft,
  type TransferBookDraft,
  type TransferEdge,
  type TransferSourceUnit,
} from './transfer-book-anthology-compiler';

function unit(unitKey: string, overrides: Partial<TransferSourceUnit> = {}): TransferSourceUnit {
  return {
    originBrainId: 'team:alpha',
    unitKey,
    rev: 1,
    flavour: 'architecture',
    status: 'accepted',
    withdrawn: false,
    effectiveClassification: 'internal',
    statement: `Statement of ${unitKey}`,
    evidence: [
      {
        originKey: `origin-${unitKey}`,
        synthetic: false,
        quote: `Quote for ${unitKey}`,
        quoteHash: `hash-${unitKey}`,
      },
    ],
    ...overrides,
  };
}

function keys(units: readonly TransferSourceUnit[]): string[] {
  return units.map((u) => u.unitKey);
}

const chain: TransferEdge[] = [
  { fromKey: 'a', toKey: 'b', kind: 'CAUSED' },
  { fromKey: 'b', toKey: 'c', kind: 'PRECEDENT_FOR' },
  { fromKey: 'c', toKey: 'd', kind: 'CAUSED' },
  { fromKey: 'a', toKey: 'x', kind: 'INFLUENCED' },
];
const chainUnits = ['a', 'b', 'c', 'd', 'x'].map((k) => unit(k));

describe('transfer unit selection', () => {
  it('excludes a confidential unit when the target ceiling is internal', () => {
    const units = [unit('a'), unit('b', { effectiveClassification: 'confidential' })];
    const selected = selectTransferUnits({
      seeds: ['a', 'b'],
      units,
      edges: [],
      callerCeiling: 'confidential',
      targetCeiling: 'internal',
    });
    expect(keys(selected)).toEqual(['a']);
  });

  it('applies the stricter ceiling whichever side holds it', () => {
    const units = [unit('a', { effectiveClassification: 'confidential' })];
    for (const [caller, target] of [
      ['internal', 'confidential'],
      ['confidential', 'internal'],
    ] as const) {
      expect(
        selectTransferUnits({
          seeds: ['a'],
          units,
          edges: [],
          callerCeiling: caller,
          targetCeiling: target,
        }),
      ).toEqual([]);
    }
  });

  it('never selects restricted, withdrawn or non-accepted units', () => {
    const units = [
      unit('r', { effectiveClassification: 'restricted' }),
      unit('w', { withdrawn: true }),
      unit('p', { status: 'proposed' }),
      unit('ok'),
    ];
    const selected = selectTransferUnits({
      seeds: ['r', 'w', 'p', 'ok'],
      units,
      edges: [],
      callerCeiling: 'restricted',
      targetCeiling: 'restricted',
    });
    expect(keys(selected)).toEqual(['ok']);
  });

  it('stops expansion at two hops and ignores influence edges', () => {
    const selected = selectTransferUnits({
      seeds: ['a'],
      units: chainUnits,
      edges: chain,
      callerCeiling: 'internal',
      targetCeiling: 'internal',
    });
    expect(keys(selected)).toEqual(['a', 'b', 'c']);
  });

  it('expands in both directions along causal edges', () => {
    const selected = selectTransferUnits({
      seeds: ['c'],
      units: chainUnits,
      edges: chain,
      callerCeiling: 'internal',
      targetCeiling: 'internal',
    });
    expect(keys(selected)).toEqual(['a', 'b', 'c', 'd']);
  });

  it('does not expand through an ineligible unit', () => {
    const units = chainUnits.map((u) =>
      u.unitKey === 'b' ? unit('b', { effectiveClassification: 'restricted' }) : u,
    );
    const selected = selectTransferUnits({
      seeds: ['a'],
      units,
      edges: chain,
      callerCeiling: 'internal',
      targetCeiling: 'internal',
    });
    expect(keys(selected)).toEqual(['a']);
  });
});

describe('lens assignment', () => {
  it('maps flavours and roles to the four lenses', () => {
    expect(assignLens(unit('u', { flavour: 'note', orgRole: 'position' }))).toBe(
      'architecture_positions',
    );
    expect(assignLens(unit('u', { flavour: 'decision' }))).toBe('decisions_causal_why');
    expect(assignLens(unit('u', { flavour: 'decision-record' }))).toBe('decisions_causal_why');
    expect(assignLens(unit('u', { flavour: 'note' }), new Set(['u']))).toBe('decisions_causal_why');
    for (const flavour of ['runbook', 'pitfall', 'incident']) {
      expect(assignLens(unit('u', { flavour }))).toBe('runbooks_pitfalls');
    }
    for (const flavour of ['data-asset', 'metric-definition', 'taxonomy', 'glossary', 'question']) {
      expect(assignLens(unit('u', { flavour }))).toBe('contracts_glossary_unknowns');
    }
    expect(assignLens(unit('u', { flavour: 'something-else' }))).toBe('architecture_positions');
  });
});

describe('citations and draft validation', () => {
  const units = [
    unit('arch'),
    unit('why', { flavour: 'decision' }),
    unit('synth', {
      evidence: [
        { originKey: 'origin-s', synthetic: true, quote: 'Generated', quoteHash: 'hash-synth' },
      ],
    }),
  ];

  it('formats citations that match the pattern', () => {
    expect(formatTransferCitation(units[0] as TransferSourceUnit)).toBe('team:alpha:arch@r1');
    expect(TRANSFER_CITATION_PATTERN.test('team:alpha:arch@r1')).toBe(true);
    expect(TRANSFER_CITATION_PATTERN.test('arch@r1')).toBe(false);
  });

  function draft(
    paragraph: TransferBookDraft['chapters'][number]['paragraphs'][number],
  ): TransferBookDraft {
    return { chapters: [{ lens: 'architecture_positions', paragraphs: [paragraph] }] };
  }

  it('accepts a paragraph pinned to an eligible unit and its evidence quote', () => {
    const result = validateTransferDraft(
      draft({
        kind: 'paragraph',
        text: 'Grounded.',
        citations: [{ ref: 'team:alpha:arch@r1', quoteHash: 'hash-arch' }],
      }),
      units,
    );
    expect(result.ok).toBe(true);
  });

  it('rejects a paragraph without citations and reports its position', () => {
    const result = validateTransferDraft(
      draft({ kind: 'paragraph', text: 'Floating claim.', citations: [] }),
      units,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('validation_failed');
      expect(result.error.details?.unpinned).toEqual([{ chapter: 0, paragraph: 0 }]);
    }
  });

  it('rejects a callout without citations', () => {
    expect(
      validateTransferDraft(draft({ kind: 'callout', text: 'Careful.', citations: [] }), units).ok,
    ).toBe(false);
  });

  it('rejects a reference to a unit that is not eligible', () => {
    const result = validateTransferDraft(
      draft({
        kind: 'paragraph',
        text: 'x',
        citations: [{ ref: 'team:alpha:ghost@r1', quoteHash: 'hash-ghost' }],
      }),
      units,
    );
    expect(result.ok).toBe(false);
  });

  it('rejects a quote hash that belongs to a different unit', () => {
    const result = validateTransferDraft(
      draft({
        kind: 'paragraph',
        text: 'x',
        citations: [{ ref: 'team:alpha:arch@r1', quoteHash: 'hash-why' }],
      }),
      units,
    );
    expect(result.ok).toBe(false);
  });

  it('rejects a pin that rests on synthetic evidence only', () => {
    const result = validateTransferDraft(
      draft({
        kind: 'paragraph',
        text: 'x',
        citations: [{ ref: 'team:alpha:synth@r1', quoteHash: 'hash-synth' }],
      }),
      units,
    );
    expect(result.ok).toBe(false);
  });
});

describe('transfer book assembly', () => {
  const units = [
    unit('arch', {
      evidence: [
        {
          originKey: 'origin-1',
          synthetic: false,
          quote: 'Quote for arch',
          quoteHash: 'hash-arch',
        },
        { originKey: 'origin-2', synthetic: true, quote: 'Paraphrase', quoteHash: 'hash-para' },
      ],
    }),
    unit('why', { flavour: 'decision' }),
    unit('glossary-1', { flavour: 'glossary' }),
  ];
  const draft: TransferBookDraft = {
    chapters: [
      {
        lens: 'contracts_glossary_unknowns',
        paragraphs: [
          {
            kind: 'paragraph',
            text: 'Terms in use.',
            citations: [{ ref: 'team:alpha:glossary-1@r1', quoteHash: 'hash-glossary-1' }],
          },
        ],
      },
      {
        lens: 'architecture_positions',
        paragraphs: [
          {
            kind: 'paragraph',
            text: 'The system has one entry point.',
            citations: [{ ref: 'team:alpha:arch@r1', quoteHash: 'hash-arch' }],
          },
          {
            kind: 'callout',
            text: 'Mind the single point of entry.',
            citations: [{ ref: 'team:alpha:arch@r1', quoteHash: 'hash-arch' }],
          },
        ],
      },
    ],
  };
  const input = {
    draft,
    eligibleUnits: units,
    transferMode: 'team_to_personal_onboarding' as const,
    slug: 'alpha-onboarding',
    title: 'Alpha onboarding',
  };

  it('emits chapters in lens order, skipping empty lenses', () => {
    const result = compileTransferBookAst(input);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.ast.children.map((c) => c.title)).toEqual([
      'Architecture & Positions',
      'Contracts, Glossary & Unknown Unknowns',
    ]);
    expect(result.value.ast.frontmatter.book_kind).toBe('transfer');
    expect(result.value.ast.frontmatter.shelf).toBe('Study & Mastery');
  });

  it('pins every paragraph with claim citations carrying the evidence quote', () => {
    const result = compileTransferBookAst(input);
    expect(result.ok).toBe(true);
    if (result.ok) {
      const first = result.value.ast.children[0];
      expect(first?.children[1]).toEqual({
        kind: 'claim_cite',
        unitKey: 'team:alpha:arch',
        revision: 1,
        quote: 'Quote for arch',
      });
    }
  });

  it('uses another shelf when the transfer injects into a team brain', () => {
    const result = compileTransferBookAst({ ...input, transferMode: 'team_to_team_inject' });
    expect(result.ok && result.value.ast.frontmatter.shelf).toBe('Architecture & Systems');
  });

  it('produces a stable hash that survives a markdown round trip', () => {
    const first = compileTransferBookAst(input);
    const second = compileTransferBookAst(input);
    expect(first.ok && second.ok).toBe(true);
    if (!first.ok || !second.ok) {
      return;
    }
    expect(first.value.bookAstSha256).toBe(second.value.bookAstSha256);
    expect(first.value.bookAstSha256).toBe(
      `sha256:${sha256Hex(canonicalJson(normalizeBookAst(first.value.ast)))}`,
    );
    const reparsed = parseMarkdownToBook(compileBookToMarkdown(first.value.ast));
    expect(reparsed.ok).toBe(true);
    if (reparsed.ok) {
      expect(`sha256:${sha256Hex(canonicalJson(normalizeBookAst(reparsed.value)))}`).toBe(
        first.value.bookAstSha256,
      );
    }
  });

  it('changes the hash when the prose changes', () => {
    const changed = compileTransferBookAst({
      ...input,
      draft: {
        chapters: [
          {
            lens: 'architecture_positions',
            paragraphs: [
              {
                kind: 'paragraph',
                text: 'Different.',
                citations: [{ ref: 'team:alpha:arch@r1', quoteHash: 'hash-arch' }],
              },
            ],
          },
        ],
      },
    });
    const base = compileTransferBookAst(input);
    expect(changed.ok && base.ok && changed.value.bookAstSha256 !== base.value.bookAstSha256).toBe(
      true,
    );
  });

  it('refuses to assemble an ungrounded draft', () => {
    const result = compileTransferBookAst({
      ...input,
      draft: {
        chapters: [
          {
            lens: 'architecture_positions',
            paragraphs: [{ kind: 'paragraph', text: 'Loose.', citations: [] }],
          },
        ],
      },
    });
    expect(result.ok).toBe(false);
  });

  it('keeps original origin keys in the lineage and never adds the book as an origin', () => {
    const result = compileTransferBookAst(input);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.lineage).toEqual([
        {
          originBrainId: 'team:alpha',
          unitKey: 'arch',
          rev: 1,
          originKeys: ['origin-1', 'origin-2'],
        },
        {
          originBrainId: 'team:alpha',
          unitKey: 'glossary-1',
          rev: 1,
          originKeys: ['origin-glossary-1'],
        },
      ]);
      expect(JSON.stringify(result.value.lineage)).not.toContain('alpha-onboarding');
    }
  });
});
