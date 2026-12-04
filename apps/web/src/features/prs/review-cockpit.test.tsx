// SPDX-License-Identifier: Apache-2.0
/** Behaviour tests for the own review cockpit. */

import { hashPayload } from '@ambrosio/kernel';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { FINGERPRINT, HEAD_SHA, OTHER_SHA, REVIEW_ID, finding, review, snapshot } from './fixtures';
import { buildOwnReviewPayload } from './pr-derivations';
import { ReviewCockpit, type ReviewCockpitProps } from './review-cockpit';

const hooks = vi.hoisted(() => ({
  usePr: vi.fn(),
  useReview: vi.fn(),
  useFindings: vi.fn(),
  useStartReview: vi.fn(),
  useFindingVerdict: vi.fn(),
  useCreateReviewInstruction: vi.fn(),
  usePostOwnReview: vi.fn(),
  useCreateApproval: vi.fn(),
  useSettings: vi.fn(),
  useToggles: vi.fn(),
}));

vi.mock('../../api/hooks/reviews', () => ({
  usePr: hooks.usePr,
  useReview: hooks.useReview,
  useFindings: hooks.useFindings,
  useStartReview: hooks.useStartReview,
  useFindingVerdict: hooks.useFindingVerdict,
  useCreateReviewInstruction: hooks.useCreateReviewInstruction,
  usePostOwnReview: hooks.usePostOwnReview,
}));

vi.mock('../../api/hooks/platform', () => ({
  useCreateApproval: hooks.useCreateApproval,
  useSettings: hooks.useSettings,
  useToggles: hooks.useToggles,
}));

vi.mock('../validation/monaco-review-pane', () => ({
  MonacoReviewPane: ({
    path,
    renderHover,
  }: {
    path: string;
    renderHover?: (range: {
      path: string;
      side: 'original' | 'modified';
      startLine: number;
      endLine: number;
    }) => React.ReactNode;
  }): React.JSX.Element => (
    <div data-testid="monaco-review-pane">
      {path}
      <div data-testid="hover-modified">
        {renderHover?.({ path, side: 'modified', startLine: 2, endLine: 2 })}
      </div>
      <div data-testid="hover-original">
        {renderHover?.({ path, side: 'original', startLine: 2, endLine: 2 })}
      </div>
    </div>
  ),
}));

vi.mock('../validation/hover-explainer-card', () => ({
  HoverExplainerCard: ({ request }: { request: unknown }): React.JSX.Element => (
    <span data-testid="hover-card">{JSON.stringify(request)}</span>
  ),
}));

const APPROVAL_ID = '22222222-2222-4222-8222-222222222222';

const verdictMutate = vi.fn();
const instructionMutate = vi.fn();
const postMutateAsync = vi.fn();
const approvalMutateAsync = vi.fn();

function setup(options: {
  findings?: ReturnType<typeof finding>[];
  reviewOverrides?: Parameters<typeof review>[0];
  roundCap?: number;
  posting?: 'on' | 'off';
}): void {
  const findings = options.findings ?? [finding({ humanVerdict: 'accepted' })];
  hooks.usePr.mockReturnValue({ data: { snapshot: snapshot(45, { title: 'Add retry budget' }) } });
  hooks.useReview.mockReturnValue({
    data: review(options.reviewOverrides),
    isLoading: false,
    isError: false,
  });
  hooks.useFindings.mockReturnValue({ data: { items: findings }, isLoading: false });
  hooks.useStartReview.mockReturnValue({ mutate: vi.fn(), isPending: false });
  hooks.useFindingVerdict.mockReturnValue({ mutate: verdictMutate, isPending: false });
  hooks.useCreateReviewInstruction.mockReturnValue({ mutate: instructionMutate, isPending: false });
  hooks.usePostOwnReview.mockReturnValue({ mutateAsync: postMutateAsync, isPending: false });
  hooks.useCreateApproval.mockReturnValue({ mutateAsync: approvalMutateAsync, isPending: false });
  hooks.useSettings.mockReturnValue({
    data: { values: { 'review.roundCap': options.roundCap ?? 3 } },
  });
  hooks.useToggles.mockReturnValue({
    data: {
      items: [
        {
          key: 'github.posting.enabled',
          mode: options.posting ?? 'on',
          locked: false,
          setByLayer: 'default',
        },
      ],
    },
  });
}

function renderCockpit(props: ReviewCockpitProps = {}): void {
  render(
    <MemoryRouter initialEntries={[`/prs/45/review?review=${REVIEW_ID}`]}>
      <Routes>
        <Route path="/prs/:prId/review" element={<ReviewCockpit {...props} />} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  for (const mock of [verdictMutate, instructionMutate, postMutateAsync, approvalMutateAsync]) {
    mock.mockReset();
  }
  approvalMutateAsync.mockResolvedValue({ id: APPROVAL_ID });
  postMutateAsync.mockResolvedValue(review());
});

describe('ReviewCockpit', () => {
  it('shows the title, short head SHA, policy version and round counter', () => {
    setup({});
    renderCockpit();
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Add retry budget');
    expect(screen.getByTestId('review-head-sha')).toHaveTextContent(`Head ${HEAD_SHA.slice(0, 7)}`);
    expect(screen.getByTestId('review-policy-version')).toHaveTextContent('policy-1');
    expect(screen.getByTestId('review-round')).toHaveTextContent('Round 1 of 3');
  });

  it('records a verdict bound to the review head SHA', async () => {
    const user = userEvent.setup();
    setup({ findings: [finding()] });
    renderCockpit();
    await user.click(screen.getByTestId(`finding-${FINGERPRINT}-verdict-accepted`));
    expect(verdictMutate).toHaveBeenCalledWith(
      { id: FINGERPRINT, reviewId: REVIEW_ID, verdict: 'accepted', headSha: HEAD_SHA },
      expect.anything(),
    );
  });

  it('marks the review stale and disables posting and verdicts when the PR head moved', () => {
    setup({});
    renderCockpit({ currentHeadSha: OTHER_SHA });
    expect(screen.getByTestId('review-stale-banner')).toBeInTheDocument();
    expect(screen.getByTestId('review-post')).toBeDisabled();
    expect(screen.getByTestId(`finding-${FINGERPRINT}-verdict-accepted`)).toBeDisabled();
  });

  it('marks the review stale and disables posting when the policy version changed', () => {
    setup({});
    renderCockpit({ currentPolicyVersion: 'policy-2' });
    expect(screen.getByTestId('review-stale-banner')).toBeInTheDocument();
    expect(screen.getByTestId('review-post')).toBeDisabled();
  });

  it('marks the review stale when a finding was recorded against another head', () => {
    setup({ findings: [finding({ headSha: OTHER_SHA, humanVerdict: 'accepted' })] });
    renderCockpit();
    expect(screen.getByTestId('review-stale-banner')).toBeInTheDocument();
    expect(screen.getByTestId('review-post')).toBeDisabled();
  });

  it('has no stale banner and an enabled post button for a fresh review with a confirmed finding', () => {
    setup({});
    renderCockpit();
    expect(screen.queryByTestId('review-stale-banner')).toBeNull();
    expect(screen.getByTestId('review-post')).toBeEnabled();
  });

  it('disables the instruction input with an explanation once the round cap is reached', () => {
    setup({ roundCap: 1 });
    renderCockpit();
    expect(screen.getByTestId('review-instruction-input')).toBeDisabled();
    expect(screen.getByTestId('review-instruction-capped')).toHaveTextContent('round limit of 1');
  });

  it('sends instructions for the next round while rounds remain', async () => {
    const user = userEvent.setup();
    setup({});
    renderCockpit();
    await user.type(screen.getByTestId('review-instruction-input'), 'Focus on retries');
    await user.click(screen.getByTestId('review-instruction-send'));
    expect(instructionMutate).toHaveBeenCalledWith(
      { reviewId: REVIEW_ID, body: 'Focus on retries' },
      expect.anything(),
    );
  });

  it('opens the confirmation with event COMMENT, destination, head SHA and payload hash then posts with the approval id', async () => {
    const user = userEvent.setup();
    const confirmed = finding({ humanVerdict: 'accepted' });
    setup({ findings: [confirmed] });
    renderCockpit();
    await user.click(screen.getByTestId('review-post'));

    const dialog = await screen.findByTestId('confirm-write-dialog');
    const payload = buildOwnReviewPayload(HEAD_SHA, [confirmed]);
    expect(dialog).toHaveTextContent('COMMENT');
    expect(dialog).toHaveTextContent('acme/app#45');
    expect(dialog).toHaveTextContent(HEAD_SHA);
    expect(dialog).toHaveTextContent(hashPayload(payload));
    expect(dialog).toHaveTextContent('github.review.own');

    await user.click(within(dialog).getByRole('button', { name: 'Confirm' }));
    await waitFor(() => {
      expect(postMutateAsync).toHaveBeenCalledTimes(1);
    });
    expect(approvalMutateAsync).toHaveBeenCalledWith({
      action: 'github.review.own',
      payload,
      binding: { headSha: HEAD_SHA },
    });
    expect(postMutateAsync).toHaveBeenCalledWith({
      reviewId: REVIEW_ID,
      headSha: HEAD_SHA,
      findingIds: [FINGERPRINT],
      approvalId: APPROVAL_ID,
    });
  });

  it('does not retry a failed post on its own', async () => {
    const user = userEvent.setup();
    setup({});
    postMutateAsync.mockRejectedValue({
      status: 403,
      code: 'approval_invalid',
      title: 'Approval no longer valid',
    });
    renderCockpit();
    await user.click(screen.getByTestId('review-post'));
    const dialog = await screen.findByTestId('confirm-write-dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Confirm' }));
    expect(await screen.findByText(/Approval no longer valid/)).toBeInTheDocument();
    expect(postMutateAsync).toHaveBeenCalledTimes(1);
    expect(approvalMutateAsync).toHaveBeenCalledTimes(1);
  });

  it('offers only Copy review when posting is turned off', async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    const original = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    try {
      setup({ posting: 'off' });
      renderCockpit();
      expect(screen.getByTestId('review-post')).toBeDisabled();
      await user.click(screen.getByTestId('review-copy'));
      expect(writeText).toHaveBeenCalledTimes(1);
      expect(writeText.mock.calls[0]?.[0]).toContain('src/a.ts:12');
    } finally {
      if (original === undefined) {
        Reflect.deleteProperty(navigator, 'clipboard');
      } else {
        Object.defineProperty(navigator, 'clipboard', original);
      }
    }
  });

  it('renders the Monaco pane for supplied files', () => {
    setup({});
    renderCockpit({
      files: [{ path: 'src/a.ts', language: 'typescript', original: 'a', modified: 'b' }],
    });
    expect(screen.getByTestId('monaco-review-pane')).toHaveTextContent('src/a.ts');
  });

  it('has no control named approve, request changes or merge', () => {
    setup({});
    renderCockpit();
    const controls = [...screen.queryAllByRole('button'), ...screen.queryAllByRole('menuitem')];
    for (const control of controls) {
      expect(control).not.toHaveAccessibleName(/approve|request changes|merge/i);
    }
  });

  it('explains hovered modified-side code from the file blob and never the original side', () => {
    setup({});
    renderCockpit({
      files: [
        {
          path: 'src/a.ts',
          language: 'typescript',
          original: 'x',
          modified: 'line one\nline two',
          blobSha: 'abc123',
        },
      ],
    });
    const card = within(screen.getByTestId('hover-modified')).getByTestId('hover-card');
    const request = JSON.parse(card.textContent ?? '') as Record<string, unknown>;
    expect(request).toEqual({
      repoSlug: 'acme/app',
      filePath: 'src/a.ts',
      blobSha: 'abc123',
      astNodeRange: { startByte: 9, endByte: 17 },
    });
    expect(within(screen.getByTestId('hover-original')).queryByTestId('hover-card')).toBeNull();
  });

  it('offers no hover explanation when the blob SHA is unknown', () => {
    setup({});
    renderCockpit({
      files: [{ path: 'src/a.ts', language: 'typescript', original: 'a', modified: 'b' }],
    });
    expect(screen.queryByTestId('hover-card')).toBeNull();
  });
});
