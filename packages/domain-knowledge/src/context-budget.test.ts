// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { hashPayload } from '@ambrosio/kernel';

import { packContext, CONTEXT_BUDGETS_BY_MODEL_CLASS } from './context-budget';

const stepId = '018f1234-5678-7890-abcd-ef1234567890';
const policyHash = `sha256:${'b'.repeat(64)}`;
const bagHash = `sha256:${'c'.repeat(64)}`;

describe('packContext', () => {
  it('packs within the model-class budget and usedTokens never exceeds budgetTokens', () => {
    const result = packContext({
      stepId,
      modelClass: 'fast-coder',
      mandatory: [
        {
          type: 'ticket-spec',
          ref: 'draft:018f1234-5678-7890-abcd-ef1234567891@v1',
          text: 'confirmed task specification body',
          mandatory: true,
        },
      ],
      ranked: [
        {
          type: 'ku',
          ref: 'feature/flag@r1',
          text: 'unit one content',
          reason: 'concept match',
          relevance: 1,
          classification: 'internal',
        },
        {
          type: 'ku',
          ref: 'feature/other@r1',
          text: 'unit two content',
          relevance: 0.5,
          classification: 'internal',
        },
      ],
      policyBundleHash: policyHash,
      brainWatermark: 1,
      bagSnapshotHash: bagHash,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.budgetTokens).toBe(CONTEXT_BUDGETS_BY_MODEL_CLASS['fast-coder']);
    expect(result.value.usedTokens).toBeLessThanOrEqual(result.value.budgetTokens);
    expect(result.value.policyBundleHash).toBe(policyHash);
    expect(result.value.brainWatermark).toBe(1);
    expect(result.value.bagSnapshotHash).toBe(bagHash);
  });

  it('returns budget_exceeded when mandatory items alone exceed the budget', () => {
    const result = packContext({
      stepId,
      modelClass: 'verifier',
      mandatory: [
        {
          type: 'ticket-spec',
          ref: 'policy:bundle@v1',
          text: 'x'.repeat(CONTEXT_BUDGETS_BY_MODEL_CLASS.verifier * 5),
          mandatory: true,
        },
      ],
      ranked: [],
    });

    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('budget_exceeded');
  });

  it('keeps bag references within the slice budget', () => {
    const result = packContext({
      stepId,
      modelClass: 'planner',
      mandatory: [],
      ranked: [],
      bagReferences: [
        {
          ref: 'agent/ref/one',
          text: 'one',
          tokens: 800,
          unconfirmed: true,
          classification: 'internal',
        },
        { ref: 'agent/ref/two', text: 'two', tokens: 800, classification: 'internal' },
      ],
      bagTokenBudget: 1500,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    const bagItems = result.value.items.filter((item) => item.type === 'reference');
    expect(bagItems).toHaveLength(1);
    expect(bagItems[0]?.reason).toBe('unconfirmed bag reference');
    expect(bagItems.reduce((sum, item) => sum + item.tokens, 0)).toBeLessThanOrEqual(1500);
  });

  it('returns invariant_violated for restricted content and keeps manifest hash stable', () => {
    const baseInput = {
      stepId,
      modelClass: 'writer' as const,
      mandatory: [
        {
          type: 'ticket-spec' as const,
          ref: 'draft:1@v1',
          text: 'safe',
          mandatory: true,
        },
      ],
      ranked: [] as const,
      policyBundleHash: policyHash,
    };

    const okManifest = packContext(baseInput);
    expect(okManifest.ok).toBe(true);
    if (!okManifest.ok) {
      return;
    }

    const restricted = packContext({
      ...baseInput,
      ranked: [
        {
          type: 'ku',
          ref: 'secret@r1',
          text: 'hidden',
          classification: 'restricted',
        },
      ],
    });
    expect(restricted.ok).toBe(false);
    if (restricted.ok) {
      return;
    }
    expect(restricted.error.code).toBe('invariant_violated');

    const recomputed = hashPayload({
      stepId: okManifest.value.stepId,
      budgetTokens: okManifest.value.budgetTokens,
      usedTokens: okManifest.value.usedTokens,
      items: okManifest.value.items,
      policyBundleHash: okManifest.value.policyBundleHash,
    });
    expect(recomputed).toBe(okManifest.value.hash);
  });

  it('returns validation_failed for an unknown model class', () => {
    const result = packContext({
      stepId,
      modelClass: 'nope',
      mandatory: [],
      ranked: [],
    });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('validation_failed');
  });

  it('packs mandatory items before ranked candidates and skips oversized ranked items whole', () => {
    const result = packContext({
      stepId,
      modelClass: 'verifier',
      mandatory: [
        {
          type: 'ticket-spec',
          ref: 'draft:1@v1',
          text: 'must pack first',
          mandatory: true,
        },
      ],
      ranked: [
        {
          type: 'ku',
          ref: 'big@r1',
          text: 'x'.repeat(50_000),
          classification: 'internal',
        },
        {
          type: 'ku',
          ref: 'small@r1',
          text: 'small body',
          classification: 'internal',
        },
      ],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.items[0]?.ref).toBe('draft:1@v1');
    expect(result.value.items.some((item) => item.ref === 'big@r1')).toBe(false);
    expect(result.value.items.some((item) => item.ref === 'small@r1')).toBe(true);
  });

  it('returns invariant_violated for a restricted bag reference', () => {
    const result = packContext({
      stepId,
      modelClass: 'writer',
      mandatory: [],
      ranked: [],
      bagReferences: [
        {
          ref: 'agent/ref/secret',
          text: 'secret',
          tokens: 10,
          classification: 'restricted',
        },
      ],
    });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('invariant_violated');
  });

  it('returns invariant_violated when classification is missing on packable items', () => {
    const result = packContext({
      stepId,
      modelClass: 'writer',
      mandatory: [],
      ranked: [{ type: 'ku', ref: 'feature/x@r1', text: 'body' }],
    });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('invariant_violated');
  });

  it('returns validation_failed for invalid bag token counts and skips bag refs that do not fit', () => {
    const invalid = packContext({
      stepId,
      modelClass: 'planner',
      mandatory: [],
      ranked: [],
      bagReferences: [
        { ref: 'agent/ref/bad', text: 'bad', tokens: -1, classification: 'internal' },
      ],
    });
    expect(invalid.ok).toBe(false);
    if (invalid.ok) {
      return;
    }
    expect(invalid.error.code).toBe('validation_failed');

    const skipped = packContext({
      stepId,
      modelClass: 'planner',
      mandatory: [],
      ranked: [],
      bagTokenBudget: 500,
      bagReferences: [
        { ref: 'agent/ref/large', text: 'large', tokens: 600, classification: 'internal' },
        { ref: 'agent/ref/small', text: 'small', tokens: 200, classification: 'internal' },
      ],
    });
    expect(skipped.ok).toBe(true);
    if (!skipped.ok) {
      return;
    }
    const bagRefs = skipped.value.items.filter((item) => item.type === 'reference');
    expect(bagRefs.map((item) => item.ref)).toEqual(['agent/ref/small']);
  });

  it('prefers a distinct item over a near-duplicate when relevance is equal', () => {
    const duplicateText = 'shared wording for feature flags and rollout policy';
    const fillTokens = CONTEXT_BUDGETS_BY_MODEL_CLASS.reviewer - 25;
    const result = packContext({
      stepId,
      modelClass: 'reviewer',
      mandatory: [
        {
          type: 'ticket-spec',
          ref: 'draft:fill@v1',
          text: 'x'.repeat(fillTokens * 4),
          mandatory: true,
        },
      ],
      ranked: [
        {
          type: 'ku',
          ref: 'feature/a@r1',
          text: duplicateText,
          relevance: 1,
          classification: 'internal',
        },
        {
          type: 'ku',
          ref: 'feature/b@r1',
          text: `${duplicateText} extra`,
          relevance: 1,
          classification: 'internal',
        },
        {
          type: 'ku',
          ref: 'feature/distinct@r1',
          text: 'unrelated architecture constraints',
          relevance: 0.95,
          classification: 'internal',
        },
      ],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    const refs = result.value.items.map((item) => item.ref);
    expect(refs).toContain('feature/a@r1');
    expect(refs).not.toContain('feature/b@r1');
    expect(refs).toContain('feature/distinct@r1');
  });
});
