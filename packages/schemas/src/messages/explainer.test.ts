// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';

import { EXPLAINER_BLOCK_TYPES, ExplainerBlock, ExplainerDocument } from './explainer';

const gitSha = 'a'.repeat(40);

const typedExplainer = {
  explainerId: 'ex_1',
  subject: { kind: 'pr', ref: 'acme/monolith#12345' },
  blocks: [
    { type: 'summary', text: 'Summary text.', cites: ['ku_1'] },
    {
      type: 'diagram',
      format: 'mermaid',
      source: 'flowchart LR; A-->B',
      cites: ['anchor_7'],
    },
    {
      type: 'code',
      repo: 'acme/monolith',
      path: 'src/example.ts',
      sha: gitSha,
      lines: [10, 30],
    },
    {
      type: 'check',
      question: 'What happens when the flag is off?',
      answerCites: ['ku_9'],
    },
  ],
  freeform: false,
};

describe('explainer', () => {
  it('accepts the example explainer and rejects html when freeform is false', () => {
    expect(Value.Check(ExplainerDocument, typedExplainer)).toBe(true);
    expect(Value.Check(ExplainerDocument, { ...typedExplainer, html: '<p>x</p>' })).toBe(false);
  });

  it('allows html only on the freeform true variant', () => {
    expect(
      Value.Check(ExplainerDocument, {
        ...typedExplainer,
        freeform: true,
        html: '<svg></svg>',
      }),
    ).toBe(true);
  });

  it('typed blocks never include an html field', () => {
    expect(
      Value.Check(ExplainerBlock, {
        type: 'paragraph',
        text: 'hello',
        html: '<script>',
      }),
    ).toBe(false);
    expect(EXPLAINER_BLOCK_TYPES).toContain('summary');
  });
});
