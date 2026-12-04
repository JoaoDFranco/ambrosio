// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';

import { CONTEXT_ITEM_TYPES, ContextManifest } from './context-manifest';

const sha = `sha256:${'a'.repeat(64)}`;

const contextManifest = {
  stepId: '018f1234-5678-7890-abcd-ef1234567890',
  budgetTokens: 20000,
  usedTokens: 14310,
  items: [
    { type: 'ticket-spec', ref: 'draft:018f1234-5678-7890-abcd-ef1234567891@v4', tokens: 1800 },
    {
      type: 'intake-dossier',
      ref: `intake:018f1234-5678-7890-abcd-ef1234567892@${sha}`,
      reason: 'confirmed intake for this work item',
      tokens: 2400,
    },
    {
      type: 'ku',
      ref: 'feature-flag@r2',
      reason: 'concept match: experiment validation',
      tokens: 220,
    },
    {
      type: 'code-example',
      ref: 'gh:acme/monolith@abcdef0123456789abcdef0123456789abcdef01:libs/models/x.scala#L10-L48',
      reason: 'similar mutation hook',
      tokens: 900,
    },
    { type: 'skill', ref: 'playwright-e2e@1.4.0', tokens: 1500 },
  ],
  hash: sha,
};

describe('context-manifest', () => {
  it('validates the example manifest with a concrete sha256 hash', () => {
    expect(Value.Check(ContextManifest, contextManifest)).toBe(true);
  });

  it('rejects placeholder hash strings and unknown item types', () => {
    expect(Value.Check(ContextManifest, { ...contextManifest, hash: 'sha256:<hash>' })).toBe(false);
    expect(
      Value.Check(ContextManifest, {
        ...contextManifest,
        items: [{ type: 'unknown', ref: 'x', tokens: 1 }],
      }),
    ).toBe(false);
    expect(CONTEXT_ITEM_TYPES).toContain('reference');
  });

  it('requires the brain watermark to be a non-negative integer', () => {
    expect(Value.Check(ContextManifest, { ...contextManifest, brainWatermark: 1842 })).toBe(true);
    expect(Value.Check(ContextManifest, { ...contextManifest, brainWatermark: 'w_1842' })).toBe(
      false,
    );
    expect(Value.Check(ContextManifest, { ...contextManifest, brainWatermark: -1 })).toBe(false);
  });
});
