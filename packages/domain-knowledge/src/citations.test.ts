// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import type { ContextManifest } from '@ambrosio/schemas';

import { parseCitation, validateClaims } from './citations';

const manifestHash = `sha256:${'d'.repeat(64)}`;

const manifest: ContextManifest = {
  stepId: '018f1234-5678-7890-abcd-ef1234567890',
  budgetTokens: 1000,
  usedTokens: 100,
  items: [
    { type: 'ku', ref: 'feature/flag@r2', tokens: 50 },
    { type: 'reference', ref: 'agent/ref/convention', tokens: 50 },
  ],
  hash: manifestHash,
};

const toolCallId = '018f1234-5678-7890-abcd-ef1234567891';

describe('parseCitation', () => {
  it('parses unit revisions, reference keys and tool-call ids', () => {
    expect(parseCitation('feature/flag@r2')).toEqual({
      kind: 'unit',
      unitKey: 'feature/flag',
      revision: 2,
    });
    expect(parseCitation('agent/ref/convention')).toEqual({
      kind: 'reference',
      key: 'agent/ref/convention',
    });
    expect(parseCitation(toolCallId)).toEqual({
      kind: 'tool',
      toolCallId: toolCallId.toLowerCase(),
    });
  });
});

describe('validateClaims', () => {
  it('flags claims without citations', () => {
    const result = validateClaims(
      [{ id: 'c1', text: 'no cites', citations: [] }],
      manifest,
      new Set<string>(),
    );
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.issues).toEqual([{ kind: 'uncited', claimId: 'c1' }]);
  });

  it('flags citations that are not in the manifest or tool log', () => {
    const result = validateClaims(
      [{ id: 'c1', text: 'bad cite', citations: ['missing/ref'] }],
      manifest,
      new Set<string>(),
    );
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.issues[0]?.kind).toBe('unknown_ref');
  });

  it('flags revision mismatch and accepts fully cited claims', () => {
    const mismatch = validateClaims(
      [{ id: 'c1', text: 'wrong rev', citations: ['feature/flag@r9'] }],
      manifest,
      new Set<string>(),
    );
    expect(mismatch.ok).toBe(false);
    if (mismatch.ok) {
      return;
    }
    expect(mismatch.error.issues[0]).toEqual({
      kind: 'revision_mismatch',
      claimId: 'c1',
      citation: 'feature/flag@r9',
      manifestRevision: 2,
      citedRevision: 9,
    });

    const ok = validateClaims(
      [
        {
          id: 'c1',
          text: 'cited',
          citations: ['feature/flag@r2', 'agent/ref/convention', toolCallId],
        },
      ],
      manifest,
      new Set([toolCallId.toLowerCase()]),
    );
    expect(ok.ok).toBe(true);

    const emptyManifest = validateClaims(
      [{ id: 'c1', text: 'cited', citations: ['feature/flag@r2'] }],
      { ...manifest, items: [] },
      new Set<string>(),
    );
    expect(emptyManifest.ok).toBe(false);
  });

  it('flags a tool-call citation that is missing from the tool log', () => {
    const missing = validateClaims(
      [{ id: 'c1', text: 'tool cite', citations: [toolCallId] }],
      manifest,
      new Set<string>(),
    );
    expect(missing.ok).toBe(false);
    if (missing.ok) {
      return;
    }
    expect(missing.error.issues[0]).toEqual({
      kind: 'unknown_ref',
      claimId: 'c1',
      citation: toolCallId,
    });
  });

  it('accepts a unit revision when another revision of the same key is also in the manifest', () => {
    const multiRevManifest: ContextManifest = {
      ...manifest,
      items: [
        { type: 'ku', ref: 'feature/flag@r1', tokens: 40 },
        { type: 'ku', ref: 'feature/flag@r2', tokens: 50 },
      ],
    };
    const ok = validateClaims(
      [{ id: 'c1', text: 'earlier rev', citations: ['feature/flag@r1'] }],
      multiRevManifest,
      new Set<string>(),
    );
    expect(ok.ok).toBe(true);
  });

  it('resolves tool-call ids in the log case-insensitively', () => {
    const ok = validateClaims(
      [{ id: 'c1', text: 'tool', citations: [toolCallId.toUpperCase()] }],
      manifest,
      new Set([toolCallId]),
    );
    expect(ok.ok).toBe(true);
  });
});
