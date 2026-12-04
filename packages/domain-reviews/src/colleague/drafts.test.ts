// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import {
  createDraft,
  derivePersistedDraftState,
  editDraft,
  voidDraftsOnHeadChange,
} from './drafts';

describe('colleague drafts', () => {
  const diffPaths = new Set(['src/a.ts']);

  it('drafts exist only for post or edit decisions and startLine must precede line', () => {
    const drop = createDraft({
      externalReviewId: 'xr_1',
      findingId: 'f_1',
      decision: 'drop',
      path: 'src/a.ts',
      line: 5,
      side: 'RIGHT',
      body: 'note',
      diffPathsAtHead: diffPaths,
      suggestionVerified: false,
    });
    expect(drop.ok).toBe(false);

    const rangeInvalid = createDraft({
      externalReviewId: 'xr_1',
      findingId: 'f_2',
      decision: 'post',
      path: 'src/a.ts',
      line: 5,
      side: 'RIGHT',
      startLine: 6,
      body: 'comment',
      diffPathsAtHead: diffPaths,
      suggestionVerified: false,
    });
    expect(rangeInvalid.ok).toBe(false);

    const created = createDraft({
      externalReviewId: 'xr_1',
      findingId: 'f_3',
      decision: 'post',
      path: 'src/a.ts',
      line: 8,
      side: 'RIGHT',
      startLine: 6,
      body: 'range comment',
      diffPathsAtHead: diffPaths,
      suggestionVerified: false,
    });
    expect(created.ok).toBe(true);
  });

  it('an unverified suggestion block is rejected', () => {
    const draft = createDraft({
      externalReviewId: 'xr_1',
      findingId: 'f_4',
      decision: 'edit',
      path: 'src/a.ts',
      line: 2,
      side: 'RIGHT',
      body: 'Try this:\n```suggestion\nconst x = 1;\n```',
      diffPathsAtHead: diffPaths,
      suggestionVerified: false,
    });
    expect(draft.ok).toBe(false);
  });

  it('head change voids approvals on unposted drafts only', () => {
    const pending = createDraft({
      externalReviewId: 'xr_1',
      findingId: 'f_5',
      decision: 'post',
      path: 'src/a.ts',
      line: 3,
      side: 'RIGHT',
      body: 'hello',
      diffPathsAtHead: diffPaths,
      suggestionVerified: false,
    });
    expect(pending.ok).toBe(true);
    if (!pending.ok) {
      return;
    }
    const approved = {
      ...pending.value,
      approvalToken: 'tok',
      payloadHash: 'sha256:abc',
    };
    const posted = {
      ...approved,
      githubCommentId: 99,
    };
    const results = voidDraftsOnHeadChange([approved, posted], 'newsha');
    expect(results[0]?.outcome).toBe('voided');
    expect(results[0]?.draft.approvalToken).toBeNull();
    expect(results[1]?.outcome).toBeUndefined();
    expect(results[1]?.draft.githubCommentId).toBe(99);

    const edited = editDraft(approved, 'updated body', { suggestionVerified: false });
    expect(edited.ok).toBe(true);
    if (edited.ok) {
      expect(edited.value.outcome).toBe('edited');
      expect(derivePersistedDraftState(edited.value.draft)).toBe('pending');
    }
  });
});
