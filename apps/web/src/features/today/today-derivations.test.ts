// SPDX-License-Identifier: Apache-2.0
/** Unit tests for Today dashboard derivation helpers. */

import type { PrSnapshot } from '@ambrosio/schemas';
import { describe, expect, it } from 'vitest';

import {
  agentPrsAwaitingReview,
  prCreatedAge,
  prExternalKey,
  digestHeadlineMarkdown,
  isAtCapacity,
  prsAwaitingReview,
} from './today-derivations';

const awaitingPr: PrSnapshot = {
  pr: {
    repo: 'example/app',
    number: 42,
    state: 'OPEN',
    draft: false,
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'BLOCKED',
    reviewDecision: 'REVIEW_REQUIRED',
    ci: { state: 'failing', failing: [{ name: 'ci', excerpt: 'failed' }] },
    unresolvedThreads: 1,
    ticketKeys: [],
    workItemExternalKey: null,
    title: 'Example change',
    createdAt: '2026-03-28T12:00:00.000Z',
    authoredByAgent: false,
  },
  dependencies: [],
  blockedBy: ['waiting on checks'],
};

describe('agentPrsAwaitingReview', () => {
  it('counts only open agent-authored PRs that still await a review decision', () => {
    const agentPr: PrSnapshot = { ...awaitingPr, pr: { ...awaitingPr.pr, authoredByAgent: true } };
    const agentDraft: PrSnapshot = {
      ...agentPr,
      pr: { ...agentPr.pr, number: 2, draft: true },
    };
    const agentMerged: PrSnapshot = {
      ...agentPr,
      pr: { ...agentPr.pr, number: 3, state: 'MERGED' },
    };
    expect(agentPrsAwaitingReview([awaitingPr, agentPr, agentDraft, agentMerged])).toBe(1);
  });
});

describe('prExternalKey', () => {
  it('prefers the work item key and falls back to the first ticket key', () => {
    const withKey: PrSnapshot = {
      ...awaitingPr,
      pr: { ...awaitingPr.pr, workItemExternalKey: 'TEAM-7', ticketKeys: ['TEAM-9'] },
    };
    const ticketOnly: PrSnapshot = {
      ...awaitingPr,
      pr: { ...awaitingPr.pr, workItemExternalKey: null, ticketKeys: ['TEAM-9'] },
    };
    expect(prExternalKey(withKey)).toBe('TEAM-7');
    expect(prExternalKey(ticketOnly)).toBe('TEAM-9');
    expect(prExternalKey(awaitingPr)).toBeUndefined();
  });
});

describe('prCreatedAge', () => {
  it('formats the age of the PR relative to now', () => {
    const now = new Date('2026-03-28T14:00:00.000Z');
    expect(prCreatedAge(awaitingPr, now)).toBe('2 h ago');
  });
});

describe('isAtCapacity', () => {
  it('treats count at or above the limit as at capacity', () => {
    expect(isAtCapacity(4, 3)).toBe(true);
    expect(isAtCapacity(3, 3)).toBe(true);
    expect(isAtCapacity(2, 3)).toBe(false);
    expect(isAtCapacity(null, 3)).toBe(false);
  });
});

describe('prsAwaitingReview', () => {
  it('keeps only open non-draft PRs that still need a review decision', () => {
    const merged: PrSnapshot = {
      ...awaitingPr,
      pr: { ...awaitingPr.pr, number: 1, state: 'MERGED' },
    };
    expect(prsAwaitingReview([awaitingPr, merged])).toHaveLength(1);
  });
});

describe('digestHeadlineMarkdown', () => {
  it('de-duplicates headline refs when building chip references', () => {
    const digest = {
      id: '11111111-1111-4111-8111-111111111111',
      kind: 'overnight' as const,
      period: '2026-01-01',
      createdAt: '2026-01-01T07:00:00.000Z',
      sections: [
        {
          key: 'dreamCycleResults' as const,
          items: [
            { ref: 'dup-ref', summary: 'First headline.' },
            { ref: 'dup-ref', summary: 'Second headline.' },
          ],
        },
      ],
    };
    const { references } = digestHeadlineMarkdown(digest);
    expect(references).toHaveLength(1);
    expect(references[0]?.kind).toBe('event');
  });
});
