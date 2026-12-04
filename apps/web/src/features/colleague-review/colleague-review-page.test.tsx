// SPDX-License-Identifier: Apache-2.0
/** Behaviour tests for the colleague review page. */

import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { buildColleaguePayload } from './colleague-payload';
import { ColleagueReviewPage, type ColleagueReviewPageProps } from './colleague-review-page';
import { DRAFTS, EXTERNAL_ID, HEAD_SHA, externalReview } from './fixtures';

const hooks = vi.hoisted(() => ({
  useExternalReview: vi.fn(),
  useDraftExternalReviewComments: vi.fn(),
  usePostExternalReview: vi.fn(),
  useCreateApproval: vi.fn(),
  useToggles: vi.fn(),
}));

vi.mock('../../api/hooks/reviews', () => ({
  useExternalReview: hooks.useExternalReview,
  useDraftExternalReviewComments: hooks.useDraftExternalReviewComments,
  usePostExternalReview: hooks.usePostExternalReview,
}));

vi.mock('../../api/hooks/platform', () => ({
  useCreateApproval: hooks.useCreateApproval,
  useToggles: hooks.useToggles,
}));

const APPROVAL_ID = '44444444-4444-4444-8444-444444444444';
const saveDrafts = vi.fn();
const post = vi.fn();
const approve = vi.fn();

function setToggles(modes: Partial<Record<string, 'on' | 'off'>>): void {
  hooks.useToggles.mockReturnValue({
    data: {
      items: Object.entries(modes).map(([key, mode]) => ({
        key,
        mode,
        locked: false,
        setByLayer: 'default',
      })),
    },
  });
}

function renderPage(props: ColleagueReviewPageProps = { initialDrafts: DRAFTS }): void {
  render(
    <MemoryRouter initialEntries={[`/colleague-reviews/${EXTERNAL_ID}`]}>
      <Routes>
        <Route path="/colleague-reviews/:id" element={<ColleagueReviewPage {...props} />} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  for (const mock of [saveDrafts, post, approve]) {
    mock.mockReset();
  }
  hooks.useExternalReview.mockReturnValue({
    data: externalReview(),
    isLoading: false,
    isError: false,
  });
  hooks.useDraftExternalReviewComments.mockReturnValue({
    mutateAsync: saveDrafts,
    isPending: false,
  });
  hooks.usePostExternalReview.mockReturnValue({ mutateAsync: post, isPending: false });
  hooks.useCreateApproval.mockReturnValue({ mutateAsync: approve, isPending: false });
  setToggles({ 'review.others.post': 'on', 'review.others.disclosure': 'on' });
  approve.mockResolvedValue({ id: APPROVAL_ID });
});

describe('ColleagueReviewPage', () => {
  it('shows the head SHA and the comment budget counter', () => {
    renderPage();
    expect(screen.getByTestId('colleague-head-sha')).toHaveTextContent(HEAD_SHA.slice(0, 7));
    expect(screen.getByTestId('colleague-budget')).toHaveTextContent('Comments 2 of 5');
  });

  it('reports sandboxed execution only when the brief asks for it and the server toggle is on', () => {
    hooks.useExternalReview.mockReturnValue({
      data: externalReview({
        brief: {
          focus: [],
          depth: 'standard',
          tone: 'neutral',
          commentBudget: 5,
          execution: 'sandboxed',
        },
      }),
    });
    setToggles({ 'review.others.post': 'on', 'review.others.execute': 'off' });
    renderPage();
    expect(screen.getByTestId('colleague-execution')).toHaveTextContent('did not run');
  });

  it('reports that sandboxed execution ran when requested and enabled', () => {
    hooks.useExternalReview.mockReturnValue({
      data: externalReview({
        brief: {
          focus: [],
          depth: 'standard',
          tone: 'neutral',
          commentBudget: 5,
          execution: 'sandboxed',
        },
      }),
    });
    setToggles({ 'review.others.post': 'on', 'review.others.execute': 'on' });
    renderPage();
    expect(screen.getByTestId('colleague-execution')).toHaveTextContent('Sandboxed execution ran');
  });

  it('lists changed agent configuration files as not loaded', () => {
    renderPage({ initialDrafts: DRAFTS, notLoadedFiles: ['agents/config.json'] });
    expect(screen.getByTestId('colleague-not-loaded')).toHaveTextContent('agents/config.json');
    expect(screen.getByTestId('colleague-not-loaded')).toHaveTextContent('not loaded');
  });

  it('shows the already raised badge for a line an existing PR comment covers', () => {
    renderPage({ initialDrafts: DRAFTS, existingComments: [{ path: 'src/a.ts', line: 10 }] });
    expect(screen.getByTestId('colleague-triage-raised-f-1-0')).toBeInTheDocument();
    expect(screen.queryByTestId('colleague-triage-raised-f-2-1')).toBeNull();
  });

  it('disables posting when the post toggle is off and leaves Copy review as the action', () => {
    setToggles({ 'review.others.post': 'off' });
    renderPage();
    expect(screen.getByTestId('colleague-post')).toBeDisabled();
    expect(screen.getByTestId('colleague-copy')).toBeEnabled();
  });

  it('opens the confirmation with COMMENT, the head SHA and the hash, then posts with the approval', async () => {
    const user = userEvent.setup();
    const { payload, payloadHash } = buildColleaguePayload(HEAD_SHA, DRAFTS, true);
    saveDrafts.mockResolvedValue({ drafts: [...DRAFTS], payloadHash });
    post.mockResolvedValue(externalReview({ status: 'posted' }));
    renderPage();
    await user.click(screen.getByTestId('colleague-post'));
    const dialog = await screen.findByTestId('confirm-write-dialog');
    expect(dialog).toHaveTextContent('COMMENT');
    expect(dialog).toHaveTextContent(HEAD_SHA);
    expect(dialog).toHaveTextContent(payloadHash);
    expect(dialog).toHaveTextContent('github.review.colleague');
    await user.click(within(dialog).getByRole('button', { name: 'Confirm' }));
    await waitFor(() => {
      expect(post).toHaveBeenCalledTimes(1);
    });
    expect(approve).toHaveBeenCalledWith({
      action: 'github.review.colleague',
      payload,
      binding: { headSha: HEAD_SHA },
    });
    expect(post).toHaveBeenCalledWith({
      id: EXTERNAL_ID,
      headSha: HEAD_SHA,
      payloadHash,
      approvalId: APPROVAL_ID,
    });
  });

  it('refuses to post when the server preview hash differs from the confirmed payload', async () => {
    const user = userEvent.setup();
    saveDrafts.mockResolvedValue({ drafts: [...DRAFTS], payloadHash: `sha256:${'0'.repeat(64)}` });
    renderPage();
    await user.click(screen.getByTestId('colleague-post'));
    const dialog = await screen.findByTestId('confirm-write-dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Confirm' }));
    expect(await screen.findByText(/review changed on the server/)).toBeInTheDocument();
    expect(approve).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });

  it('excluding a comment lowers the budget counter and removes it from the preview', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByRole('checkbox', { name: 'Include comment on line 4' }));
    expect(screen.getByTestId('colleague-budget')).toHaveTextContent('Comments 1 of 5');
    expect(screen.getByTestId('colleague-comment-preview')).not.toHaveTextContent(
      'This name hides the unit.',
    );
  });

  it('renders no author, score or ranking information and no approve, request changes or merge control', () => {
    renderPage();
    const page = screen.getByTestId('colleague-review-page');
    expect(page.textContent ?? '').not.toMatch(/author|score|ranking|leaderboard/i);
    for (const control of screen.queryAllByRole('button')) {
      expect(control).not.toHaveAccessibleName(/approve|request changes|merge/i);
    }
  });
});
