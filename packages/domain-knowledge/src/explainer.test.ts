// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import {
  EXPLAINER_BLOCK_TYPES,
  EXPLAINER_CITATION_FIELDS,
  MAX_PARAGRAPH_CHARS,
  canPromoteToBookPage,
  resolveRenderPlan,
  validateExplainer,
} from './explainer';

const gitSha = 'a'.repeat(40);

const knownRefs = new Set(['ku_1', 'anchor_7', 'ku_9']);

const typedExplainer = {
  explainerId: 'ex_1',
  subject: { kind: 'pr' as const, ref: 'example-org/example-repo#12345' },
  blocks: [
    { type: 'summary' as const, text: 'Summary text.', cites: ['ku_1'] },
    {
      type: 'diagram' as const,
      format: 'mermaid' as const,
      source: 'flowchart LR; A-->B',
      cites: ['anchor_7'],
    },
    {
      type: 'code' as const,
      repo: 'example-org/example-repo',
      path: 'src/example.ts',
      sha: gitSha,
      lines: [10, 30] as [number, number],
    },
    {
      type: 'check' as const,
      question: 'What happens when the flag is off?',
      answerCites: ['ku_9'],
    },
  ],
  freeform: false as const,
};

describe('validateExplainer typed documents', () => {
  it('accepts a valid typed document with resolved citations and yields trusted-blocks', () => {
    const validated = validateExplainer(typedExplainer, {
      knownRefs,
      freeformEnabled: false,
    });
    expect(validated.ok).toBe(true);
    if (!validated.ok) {
      return;
    }
    expect(resolveRenderPlan(validated.value)).toEqual({ renderer: 'trusted-blocks' });
    expect(canPromoteToBookPage(validated.value, false)).toBe(false);
    expect(canPromoteToBookPage(validated.value, true)).toBe(true);
  });

  it('maps citation rules to schema block types', () => {
    expect(EXPLAINER_CITATION_FIELDS.summary).toBe('cites');
    expect(EXPLAINER_CITATION_FIELDS.paragraph).toBe('none');
    expect(EXPLAINER_CITATION_FIELDS.code).toBe('self');
    expect(EXPLAINER_BLOCK_TYPES).toContain('data-flow');
  });

  it('rejects blocks with invalid self-cites and unresolved citation refs with block indices', () => {
    const badLines = validateExplainer(
      {
        ...typedExplainer,
        blocks: [
          {
            type: 'code',
            repo: 'example-org/example-repo',
            path: 'src/example.ts',
            sha: gitSha,
            lines: [30, 10],
          },
        ],
      },
      { knownRefs, freeformEnabled: false },
    );
    expect(badLines.ok).toBe(false);
    if (badLines.ok) {
      return;
    }
    expect(badLines.error.code).toBe('validation_failed');
    expect(badLines.error.details?.blockIndices).toEqual([0]);

    const unresolved = validateExplainer(typedExplainer, {
      knownRefs: new Set(['ku_1', 'anchor_7']),
      freeformEnabled: false,
    });
    expect(unresolved.ok).toBe(false);
    if (unresolved.ok) {
      return;
    }
    expect(unresolved.error.code).toBe('validation_failed');
    expect(unresolved.error.details?.unresolvedRefs).toEqual(['ku_9']);
  });

  it('rejects summary, diagram and check blocks without citations with their block indices', () => {
    const [summary, diagram, code, check] = typedExplainer.blocks;
    const result = validateExplainer(
      {
        ...typedExplainer,
        blocks: [
          summary,
          { ...summary, cites: [] },
          code,
          { type: 'check', question: 'What happens when the flag is off?' },
          diagram,
          { type: 'diagram', format: 'mermaid', source: 'flowchart LR; A-->B' },
          check,
          { ...check, answerCites: [] },
        ],
      },
      { knownRefs, freeformEnabled: false },
    );
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('validation_failed');
    expect(result.error.details?.blockIndices).toEqual([1, 3, 5, 7]);
  });

  it('reports every failing block index for mixed validation violations', () => {
    const result = validateExplainer(
      {
        ...typedExplainer,
        blocks: [
          {
            type: 'code',
            repo: 'example-org/example-repo',
            path: 'src/a.ts',
            sha: gitSha,
            lines: [30, 10],
          },
          { type: 'paragraph', text: 'Plain text.' },
          {
            type: 'code',
            repo: 'example-org/example-repo',
            path: 'src/b.ts',
            sha: gitSha,
            lines: [50, 20],
          },
        ],
      },
      { knownRefs, freeformEnabled: false },
    );
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('validation_failed');
    expect(result.error.details?.blockIndices).toEqual([0, 2]);
  });

  it('rejects invalid code sha and diagram format at the schema layer', () => {
    const badSha = validateExplainer(
      {
        ...typedExplainer,
        blocks: [
          {
            type: 'code',
            repo: 'example-org/example-repo',
            path: 'src/example.ts',
            sha: 'not-a-valid-sha',
            lines: [1, 2],
          },
        ],
      },
      { knownRefs, freeformEnabled: false },
    );
    expect(badSha.ok).toBe(false);
    if (badSha.ok) {
      return;
    }
    expect(badSha.error.code).toBe('schema_mismatch');

    const badDiagram = validateExplainer(
      {
        ...typedExplainer,
        blocks: [
          {
            type: 'diagram',
            format: 'plantuml',
            source: '@startuml',
            cites: ['ku_1'],
          },
        ],
      },
      { knownRefs, freeformEnabled: false },
    );
    expect(badDiagram.ok).toBe(false);
    if (badDiagram.ok) {
      return;
    }
    expect(badDiagram.error.code).toBe('schema_mismatch');
  });
});

describe('validateExplainer free-form mode', () => {
  it('rejects a free-form document with toggle_off when the toggle is off', () => {
    const freeform = validateExplainer(
      { ...typedExplainer, freeform: true, html: '<p>chart</p>' },
      { knownRefs, freeformEnabled: false },
    );
    expect(freeform.ok).toBe(false);
    if (freeform.ok) {
      return;
    }
    expect(freeform.error.code).toBe('toggle_off');
  });

  it('accepts free-form only via sandboxed-frame and rejects raw html fields on typed blocks', () => {
    const accepted = validateExplainer(
      { ...typedExplainer, freeform: true, html: '<svg></svg>' },
      { knownRefs, freeformEnabled: true },
    );
    expect(accepted.ok).toBe(true);
    if (!accepted.ok) {
      return;
    }
    expect(resolveRenderPlan(accepted.value)).toEqual({
      renderer: 'sandboxed-frame',
      trust: 'less-trusted',
    });

    const unknownType = validateExplainer(
      {
        ...typedExplainer,
        blocks: [{ type: 'custom-widget', label: 'nope' }],
      },
      { knownRefs, freeformEnabled: false },
    );
    expect(unknownType.ok).toBe(false);
    if (unknownType.ok) {
      return;
    }
    expect(unknownType.error.code).toBe('validation_failed');
    expect(unknownType.error.details?.blockIndices).toEqual([0]);

    const rawOnBlock = validateExplainer(
      {
        ...typedExplainer,
        blocks: [{ type: 'paragraph', text: 'hello', html: '<script>' }],
      },
      { knownRefs, freeformEnabled: false },
    );
    expect(rawOnBlock.ok).toBe(false);
    if (rawOnBlock.ok) {
      return;
    }
    expect(rawOnBlock.error.code).toBe('validation_failed');
    expect(rawOnBlock.error.details?.blockIndices).toEqual([0]);
  });
});

describe('validateExplainer limits', () => {
  it('rejects paragraphs longer than MAX_PARAGRAPH_CHARS', () => {
    const longText = 'x'.repeat(MAX_PARAGRAPH_CHARS + 1);
    const result = validateExplainer(
      {
        ...typedExplainer,
        blocks: [{ type: 'paragraph', text: longText }],
      },
      { knownRefs, freeformEnabled: false },
    );
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('validation_failed');
    expect(result.error.details?.blockIndices).toEqual([0]);
  });
});
