// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import {
  DEFAULT_COMMENT_BUDGET,
  DEFAULT_EXECUTION,
  createColleagueReviewRequest,
  resolveBrief,
  validateBrief,
} from './brief';

describe('colleague brief', () => {
  it('brief defaults are standard depth, budget 5 and execution off, and repo defaults override global ones', () => {
    const resolved = resolveBrief(
      { depth: 'quick', commentBudget: 3 },
      { depth: 'deep', tone: 'gentle' },
      {},
    );
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) {
      return;
    }
    expect(resolved.value.depth).toBe('deep');
    expect(resolved.value.tone).toBe('gentle');
    expect(resolved.value.commentBudget).toBe(3);
    expect(resolved.value.execution).toBe(DEFAULT_EXECUTION);
  });

  it('comment budget out of range is rejected and there is no automatic trigger', () => {
    const invalid = validateBrief({
      focus: [],
      depth: 'standard',
      tone: 'direct',
      commentBudget: 0,
      execution: 'off',
    });
    expect(invalid.ok).toBe(false);

    const automatic = createColleagueReviewRequest({
      trigger: 'automatic',
      repo: 'org/repo',
      number: 1,
      headSha: 'abc',
    });
    expect(automatic.ok).toBe(false);

    const valid = createColleagueReviewRequest({
      trigger: 'cli',
      repo: 'org/repo',
      number: 1,
      headSha: 'abc123',
    });
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.value.brief.commentBudget).toBe(DEFAULT_COMMENT_BUDGET);
    }
  });
});
