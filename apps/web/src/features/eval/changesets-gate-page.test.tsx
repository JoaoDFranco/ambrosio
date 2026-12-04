// SPDX-License-Identifier: Apache-2.0
/** Behaviour tests for the changeset gate page. */

import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ChangesetsGatePage } from './changesets-gate-page';

const hooks = vi.hoisted(() => ({
  useChangesets: vi.fn(),
  useGateChangeset: vi.fn(),
  usePublishChangeset: vi.fn(),
  useRevertChangeset: vi.fn(),
  useCreateApproval: vi.fn(),
}));

vi.mock('../../api/hooks/eval-v2', () => ({
  useChangesets: hooks.useChangesets,
  useGateChangeset: hooks.useGateChangeset,
  usePublishChangeset: hooks.usePublishChangeset,
  useRevertChangeset: hooks.useRevertChangeset,
}));
vi.mock('../../api/hooks/platform', () => ({ useCreateApproval: hooks.useCreateApproval }));

const HASH = `sha256:${'a'.repeat(64)}`;
const IDS = {
  pass: '018f0000-0000-7000-8000-000000000001',
  quality: '018f0000-0000-7000-8000-000000000002',
  safety: '018f0000-0000-7000-8000-000000000003',
  published: '018f0000-0000-7000-8000-000000000004',
  blockedQuality: '018f0000-0000-7000-8000-000000000005',
  ungated: '018f0000-0000-7000-8000-000000000006',
};
const refetch = vi.fn();
const APPROVAL_ID = '018f0000-0000-7000-8000-0000000000aa';

function changeset(id: string, status: string, gateOutcome: string | null) {
  return {
    id,
    status,
    proposalIds: ['p1', 'p2'],
    batchHash: HASH,
    gateOutcome,
    createdAt: '2026-01-01T00:00:00Z',
    publishedAt: status === 'published' ? '2026-01-02T00:00:00Z' : null,
  };
}

const publishMutate = vi.fn();
const publishMutateAsync = vi.fn();
const revertMutate = vi.fn();
const approvalMutateAsync = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  hooks.useChangesets.mockReturnValue({
    isLoading: false,
    isError: false,
    isSuccess: true,
    refetch,
    data: {
      items: [
        changeset(IDS.pass, 'staged', 'pass'),
        changeset(IDS.quality, 'staged', 'quality_block'),
        changeset(IDS.safety, 'staged', 'safety_block'),
        changeset(IDS.published, 'published', 'pass'),
        changeset(IDS.blockedQuality, 'blocked', 'quality_block'),
        changeset(IDS.ungated, 'staged', null),
      ],
      nextCursor: null,
    },
  });
  hooks.useGateChangeset.mockReturnValue({ isPending: false, mutate: vi.fn() });
  hooks.usePublishChangeset.mockReturnValue({
    isPending: false,
    mutate: publishMutate,
    mutateAsync: publishMutateAsync,
  });
  hooks.useRevertChangeset.mockReturnValue({ isPending: false, mutate: revertMutate });
  hooks.useCreateApproval.mockReturnValue({ isPending: false, mutateAsync: approvalMutateAsync });
  approvalMutateAsync.mockResolvedValue({ id: APPROVAL_ID });
  publishMutateAsync.mockResolvedValue({});
});

function renderPage(): void {
  render(
    <MemoryRouter initialEntries={['/ws/demo/truth/changesets']}>
      <Routes>
        <Route path="/ws/:slug/truth/changesets" element={<ChangesetsGatePage />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('ChangesetsGatePage', () => {
  it('shows status, gate badge and unit count for every changeset', () => {
    renderPage();
    const row = screen.getByTestId(`changeset-${IDS.quality}`);
    expect(within(row).getByText('staged')).toBeInTheDocument();
    expect(within(row).getByText('quality block')).toBeInTheDocument();
    expect(within(row).getByText('2 units')).toBeInTheDocument();
  });

  it('publishes a passing changeset without an approval', async () => {
    renderPage();
    await userEvent.click(screen.getByTestId(`changeset-publish-${IDS.pass}`));
    expect(publishMutate).toHaveBeenCalledWith({ id: IDS.pass, request: {} }, expect.anything());
    expect(approvalMutateAsync).not.toHaveBeenCalled();
  });

  it('renders a disabled override with an explanation for a safety block and never publishes it', async () => {
    renderPage();
    const row = screen.getByTestId(`changeset-${IDS.safety}`);
    expect(within(row).getByTestId(`changeset-override-${IDS.safety}`)).toBeDisabled();
    expect(within(row).getByText('Safety blocks cannot be overridden.')).toBeInTheDocument();
    expect(within(row).queryByTestId(`changeset-publish-${IDS.safety}`)).toBeNull();
    await userEvent.click(within(row).getByTestId(`changeset-override-${IDS.safety}`));
    expect(publishMutate).not.toHaveBeenCalled();
    expect(publishMutateAsync).not.toHaveBeenCalled();
    expect(approvalMutateAsync).not.toHaveBeenCalled();
  });

  it('requires a reason before a quality override and sends the approval id after confirmation', async () => {
    renderPage();
    const override = screen.getByTestId(`changeset-override-${IDS.quality}`);
    expect(override).toBeDisabled();
    await userEvent.type(screen.getByTestId(`changeset-reason-${IDS.quality}`), 'Known flaky');
    await userEvent.click(override);
    const dialog = await screen.findByTestId('confirm-write-dialog');
    expect(within(dialog).getByText(/changeset.override_quality/)).toBeInTheDocument();
    expect(within(dialog).getAllByText(new RegExp(HASH)).length).toBeGreaterThan(0);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Confirm' }));
    await waitFor(() => {
      expect(publishMutateAsync).toHaveBeenCalledWith({
        id: IDS.quality,
        request: { approvalId: APPROVAL_ID, reason: 'Known flaky' },
      });
    });
    expect(approvalMutateAsync).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'changeset.override_quality' }),
    );
  });

  it('asks for a plain confirmation before reverting', async () => {
    renderPage();
    await userEvent.click(screen.getByTestId(`changeset-revert-${IDS.published}`));
    expect(revertMutate).not.toHaveBeenCalled();
    await userEvent.click(screen.getByTestId(`changeset-revert-confirm-${IDS.published}`));
    expect(revertMutate).toHaveBeenCalledWith(IDS.published, expect.anything());
  });

  it('announces a conflict in the live region', async () => {
    publishMutate.mockImplementation(
      (_input: unknown, options: { onError: (error: unknown) => void }) => {
        options.onError({ status: 409, code: 'conflict', title: 'Changed' });
      },
    );
    renderPage();
    await userEvent.click(screen.getByTestId(`changeset-publish-${IDS.pass}`));
    expect(screen.getByTestId('changesets-status')).toHaveTextContent(
      'This changeset changed; review it again.',
    );
    expect(screen.getByTestId('changesets-status')).toHaveAttribute('aria-live', 'polite');
  });

  it('offers the quality override for a blocked changeset with a quality block', () => {
    renderPage();
    const row = screen.getByTestId(`changeset-${IDS.blockedQuality}`);
    expect(within(row).getByTestId(`changeset-reason-${IDS.blockedQuality}`)).toBeInTheDocument();
    expect(within(row).getByTestId(`changeset-override-${IDS.blockedQuality}`)).toBeDisabled();
  });

  it('refetches the list and explains a changed base revision after a conflict', async () => {
    publishMutate.mockImplementation(
      (_input: unknown, options: { onError: (error: unknown) => void }) => {
        options.onError({ status: 409, code: 'base_revision_changed', title: 'Changed' });
      },
    );
    renderPage();
    await userEvent.click(screen.getByTestId(`changeset-publish-${IDS.pass}`));
    expect(refetch).toHaveBeenCalled();
    expect(screen.getByTestId('changesets-status')).toHaveTextContent(
      'A unit changed after this changeset was staged',
    );
  });

  it('shows the gate report link only for gated changesets', () => {
    renderPage();
    expect(screen.getByTestId(`changeset-report-${IDS.pass}`)).toBeInTheDocument();
    expect(screen.queryByTestId(`changeset-report-${IDS.ungated}`)).toBeNull();
  });
});
