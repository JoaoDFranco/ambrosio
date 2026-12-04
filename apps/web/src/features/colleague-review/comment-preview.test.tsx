// SPDX-License-Identifier: Apache-2.0
/** Behaviour tests for the colleague comment preview. */

import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

import { buildColleaguePayload } from './colleague-payload';
import { CommentPreview } from './comment-preview';
import { DRAFTS, HEAD_SHA } from './fixtures';

const { payload } = buildColleaguePayload(HEAD_SHA, DRAFTS, true);

describe('CommentPreview', () => {
  it('fixes the event to COMMENT and lists every included comment', () => {
    render(
      <CommentPreview
        payload={payload}
        headSha={HEAD_SHA}
        destination="acme/app#46"
        postEnabled
        pending={false}
        onPost={vi.fn()}
        onCopy={vi.fn()}
      />,
    );
    const preview = screen.getByTestId('colleague-comment-preview');
    expect(preview).toHaveTextContent('Event: COMMENT');
    expect(preview).toHaveTextContent('src/a.ts:10');
    expect(preview).toHaveTextContent('Drafted with Ambrosio, reviewed by me.');
    expect(screen.queryByTestId('colleague-copy')).toBeNull();
  });

  it('disables posting and offers Copy review when posting is off', async () => {
    const user = userEvent.setup();
    const onCopy = vi.fn();
    render(
      <CommentPreview
        payload={payload}
        headSha={HEAD_SHA}
        destination="acme/app#46"
        postEnabled={false}
        pending={false}
        onPost={vi.fn()}
        onCopy={onCopy}
      />,
    );
    expect(screen.getByTestId('colleague-post')).toBeDisabled();
    await user.click(screen.getByTestId('colleague-copy'));
    expect(onCopy).toHaveBeenCalledTimes(1);
  });
});
