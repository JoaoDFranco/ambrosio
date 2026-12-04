// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import {
  FINAL_BLOCK_FENCE,
  FINAL_BLOCK_MAX_BYTES,
  FINAL_BLOCKS_MAX_COUNT,
  parseFinalBlocks,
  validateFinalBlocks,
} from './final-blocks';

const manifest = new Set(['core/analytics/read-path@r2', 'ref:rollback-policy']);

const proposalItem = {
  kind: 'skill_delta' as const,
  target: 'skill:pr-writer@1.2.0',
  rationale: 'Reviewers asked for rollback steps in recent PRs.',
  evidence: [{ kind: 'finding-verdicts', refs: ['finding-1'] }],
  status: 'open' as const,
};

function fenced(block: unknown): string {
  return `\`\`\`${FINAL_BLOCK_FENCE}\n${JSON.stringify(block)}\n\`\`\``;
}

describe('parseFinalBlocks', () => {
  it('parses answer, citations, explainer_request and proposals blocks from a final answer', () => {
    const text = [
      fenced({ kind: 'answer', markdown: 'The read path uses ClickHouse.' }),
      fenced({ kind: 'citations', refs: ['core/analytics/read-path@r2'] }),
      fenced({
        kind: 'explainer_request',
        subject: { kind: 'unit', ref: 'core/analytics/read-path@r2' },
        question: 'Walk through the ingestion stages.',
      }),
      fenced({ kind: 'proposals', items: [proposalItem] }),
    ].join('\n');

    const parsed = parseFinalBlocks(text);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      return;
    }
    expect(parsed.value.map((b) => b.kind)).toEqual([
      'answer',
      'citations',
      'explainer_request',
      'proposals',
    ]);
  });

  it('returns schema_mismatch for unknown block type, invalid JSON and duplicate answer', () => {
    const unknown = parseFinalBlocks(fenced({ kind: 'summary', text: 'nope' }));
    expect(unknown.ok).toBe(false);
    if (unknown.ok) {
      return;
    }
    expect(unknown.error.code).toBe('schema_mismatch');

    const invalidJson = parseFinalBlocks(`\`\`\`${FINAL_BLOCK_FENCE}\n{not json}\n\`\`\``);
    expect(invalidJson.ok).toBe(false);
    if (invalidJson.ok) {
      return;
    }
    expect(invalidJson.error.code).toBe('schema_mismatch');

    const duplicateAnswer = parseFinalBlocks(
      [
        fenced({ kind: 'answer', markdown: 'One' }),
        fenced({ kind: 'answer', markdown: 'Two' }),
      ].join('\n'),
    );
    expect(duplicateAnswer.ok).toBe(false);
    if (duplicateAnswer.ok) {
      return;
    }
    expect(duplicateAnswer.error.code).toBe('schema_mismatch');
  });

  it('returns schema_mismatch for extra properties, empty input and text without fences', () => {
    const extra = parseFinalBlocks(fenced({ kind: 'answer', markdown: 'Hello', unexpected: true }));
    expect(extra.ok).toBe(false);
    if (extra.ok) {
      return;
    }
    expect(extra.error.code).toBe('schema_mismatch');

    const empty = parseFinalBlocks('');
    expect(empty.ok).toBe(false);
    if (empty.ok) {
      return;
    }
    expect(empty.error.code).toBe('schema_mismatch');

    const plain = parseFinalBlocks('No typed blocks in this answer.');
    expect(plain.ok).toBe(false);
    if (plain.ok) {
      return;
    }
    expect(plain.error.code).toBe('schema_mismatch');
  });

  it('returns validation_failed when input exceeds the byte limit or block count', () => {
    const oversized = 'x'.repeat(FINAL_BLOCK_MAX_BYTES + 1);
    const tooLarge = parseFinalBlocks(oversized);
    expect(tooLarge.ok).toBe(false);
    if (tooLarge.ok) {
      return;
    }
    expect(tooLarge.error.code).toBe('validation_failed');

    const manyBlocks = Array.from({ length: FINAL_BLOCKS_MAX_COUNT + 1 }, (_, index) =>
      fenced({ kind: 'citations', refs: [`ref-${index}`] }),
    ).join('\n');
    const tooMany = parseFinalBlocks(manyBlocks);
    expect(tooMany.ok).toBe(false);
    if (tooMany.ok) {
      return;
    }
    expect(tooMany.error.code).toBe('validation_failed');
  });

  it('returns schema_mismatch for an incomplete fence after valid blocks', () => {
    const text =
      fenced({ kind: 'citations', refs: ['core/analytics/read-path@r2'] }) +
      `\n\`\`\`${FINAL_BLOCK_FENCE}\n{"kind":"citations","refs":["x"]`;
    const parsed = parseFinalBlocks(text);
    expect(parsed.ok).toBe(false);
    if (parsed.ok) {
      return;
    }
    expect(parsed.error.code).toBe('schema_mismatch');
  });

  it('returns schema_mismatch for invalid explainer subject kind and malformed proposal items', () => {
    const badSubject = parseFinalBlocks(
      fenced({
        kind: 'explainer_request',
        subject: { kind: 'not-a-kind', ref: 'core/analytics/read-path@r2' },
        question: 'Why?',
      }),
    );
    expect(badSubject.ok).toBe(false);
    if (badSubject.ok) {
      return;
    }
    expect(badSubject.error.code).toBe('schema_mismatch');

    const badProposal = parseFinalBlocks(
      fenced({ kind: 'proposals', items: [{ kind: 'skill_delta', status: 'open' }] }),
    );
    expect(badProposal.ok).toBe(false);
    if (badProposal.ok) {
      return;
    }
    expect(badProposal.error.code).toBe('schema_mismatch');
  });
});

describe('validateFinalBlocks acceptance', () => {
  it('accepts answer and citations when every ref resolves via manifest or tool calls', () => {
    const blocks = [
      { kind: 'answer' as const, markdown: 'The read path uses ClickHouse.' },
      { kind: 'citations' as const, refs: ['core/analytics/read-path@r2', 'tool-call-1'] },
    ];
    const validated = validateFinalBlocks(blocks, {
      manifestRefs: manifest,
      toolCallIds: new Set(['tool-call-1']),
    });
    expect(validated.ok).toBe(true);
    if (!validated.ok) {
      return;
    }
    expect(validated.value).toEqual(blocks);
  });

  it('rejects answers and proposals without a citations block that lists refs', () => {
    const uncitedAnswer = validateFinalBlocks(
      [{ kind: 'answer' as const, markdown: 'Unsupported claim.' }],
      { manifestRefs: manifest, toolCallIds: new Set() },
    );
    expect(uncitedAnswer.ok).toBe(false);
    if (uncitedAnswer.ok) {
      return;
    }
    expect(uncitedAnswer.error.code).toBe('validation_failed');

    const uncitedProposals = validateFinalBlocks(
      [
        { kind: 'proposals' as const, items: [proposalItem] },
        { kind: 'citations' as const, refs: [] },
      ],
      { manifestRefs: manifest, toolCallIds: new Set() },
    );
    expect(uncitedProposals.ok).toBe(false);
    if (uncitedProposals.ok) {
      return;
    }
    expect(uncitedProposals.error.code).toBe('validation_failed');
  });

  it('treats citations with refs as sufficient even when a later citations block is empty', () => {
    const blocks = [
      { kind: 'answer' as const, markdown: 'Supported claim.' },
      { kind: 'citations' as const, refs: ['core/analytics/read-path@r2'] },
      { kind: 'citations' as const, refs: [] },
    ];
    const validated = validateFinalBlocks(blocks, {
      manifestRefs: manifest,
      toolCallIds: new Set(),
    });
    expect(validated.ok).toBe(true);
  });
});

describe('validateFinalBlocks citations', () => {
  it('rejects answers citing refs absent from the manifest and tool calls', () => {
    const blocks = [
      { kind: 'answer' as const, markdown: 'Unsupported claim.' },
      { kind: 'citations' as const, refs: ['missing/unit@r9'] },
    ];
    const validated = validateFinalBlocks(blocks, {
      manifestRefs: manifest,
      toolCallIds: new Set(['tool-call-1']),
    });
    expect(validated.ok).toBe(false);
    if (validated.ok) {
      return;
    }
    expect(validated.error.code).toBe('validation_failed');
    expect(validated.error.details?.unknownRefs).toEqual(['missing/unit@r9']);
  });
});

describe('validateFinalBlocks unsafe markdown', () => {
  it('rejects answer markdown containing script or iframe tags', () => {
    const blocks = [
      { kind: 'answer' as const, markdown: 'See <script>alert(1)</script> for details.' },
      { kind: 'citations' as const, refs: ['core/analytics/read-path@r2'] },
    ];
    const script = validateFinalBlocks(blocks, {
      manifestRefs: manifest,
      toolCallIds: new Set(),
    });
    expect(script.ok).toBe(false);

    const iframeBlocks = [
      { kind: 'answer' as const, markdown: 'Embedded <iframe src="https://evil.test"></iframe>.' },
      { kind: 'citations' as const, refs: ['core/analytics/read-path@r2'] },
    ];
    const iframe = validateFinalBlocks(iframeBlocks, {
      manifestRefs: manifest,
      toolCallIds: new Set(),
    });
    expect(iframe.ok).toBe(false);
  });

  it('rejects inline event handlers and other raw HTML elements', () => {
    const onclickBlocks = [
      { kind: 'answer' as const, markdown: '<a onclick="steal()">link</a>' },
      { kind: 'citations' as const, refs: ['core/analytics/read-path@r2'] },
    ];
    const onclick = validateFinalBlocks(onclickBlocks, {
      manifestRefs: manifest,
      toolCallIds: new Set(),
    });
    expect(onclick.ok).toBe(false);

    const divBlocks = [
      { kind: 'answer' as const, markdown: '<div>plain html</div>' },
      { kind: 'citations' as const, refs: ['core/analytics/read-path@r2'] },
    ];
    const div = validateFinalBlocks(divBlocks, {
      manifestRefs: manifest,
      toolCallIds: new Set(),
    });
    expect(div.ok).toBe(false);
  });
});
