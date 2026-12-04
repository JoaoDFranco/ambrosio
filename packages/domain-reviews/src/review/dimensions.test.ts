// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { COMMENT_CLASSES, REVIEW_DIMENSIONS, getDimension, proposalTargetFor } from './dimensions';

describe('REVIEW_DIMENSIONS registry', () => {
  it('lists exactly the fourteen contract dimension keys', () => {
    const keys = REVIEW_DIMENSIONS.map((entry) => entry.key);
    expect(keys).toHaveLength(14);
    expect(keys).toEqual([
      'ticket-conformance',
      'correctness',
      'behaviour-preservation',
      'tests-fidelity',
      'error-handling',
      'security-privacy',
      'data-migrations',
      'performance',
      'rollout-flags',
      'conventions-taste',
      'design-maintainability',
      'docs-sync',
      'observability',
      'policy-compliance',
    ]);
  });

  it('returns not_found for unknown dimension keys', () => {
    const result = getDimension('not-a-dimension');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('not_found');
    }
  });
});

describe('proposalTargetFor', () => {
  const context = { prNumber: 42 };

  it('maps each comment class to its learning proposal target', () => {
    expect(proposalTargetFor('one_off_fix', context)).toEqual({ kind: 'none' });
    expect(proposalTargetFor('repo_convention', context)).toEqual({
      kind: 'repo_guidance',
      path: '.cursor/rules/review-learnings.mdc',
      prNumber: 42,
    });
    expect(proposalTargetFor('domain_knowledge', context)).toEqual({ kind: 'brain_unit' });
    expect(proposalTargetFor('personal_taste', context)).toEqual({ kind: 'personal_layer_bag' });
    expect(proposalTargetFor('ticket_ambiguity', context)).toEqual({
      kind: 'flavour_or_ticket_writer',
    });
    expect(proposalTargetFor('reviewer_false_positive', context)).toEqual({
      kind: 'reviewer_evaluation_case',
    });
  });

  it('covers every declared comment class', () => {
    for (const cls of COMMENT_CLASSES) {
      expect(proposalTargetFor(cls, context).kind).toBeDefined();
    }
  });
});
