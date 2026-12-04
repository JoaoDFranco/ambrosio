// SPDX-License-Identifier: Apache-2.0
/** Behaviour tests for the ecosystem screen: approval-gated apply and ungated audited restore. */

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { EcosystemPage } from './ecosystem-page';

const useToggles = vi.hoisted(() => vi.fn());
const useStartEcosystemScan = vi.hoisted(() => vi.fn());
const useEcosystemScan = vi.hoisted(() => vi.fn());
const useDecideEcosystemItems = vi.hoisted(() => vi.fn());
const useApplyEcosystem = vi.hoisted(() => vi.fn());
const useRestoreEcosystem = vi.hoisted(() => vi.fn());
const useCreateApproval = vi.hoisted(() => vi.fn());

vi.mock('../../api/hooks/platform', () => ({
  useToggles,
  useStartEcosystemScan,
  useEcosystemScan,
  useDecideEcosystemItems,
  useApplyEcosystem,
  useRestoreEcosystem,
  useCreateApproval,
}));

const SCAN_ID = '55555555-5555-4555-8555-555555555555';
const APPROVAL_ID = '66666666-6666-4666-8666-666666666666';

const entry = {
  path: '/home/me/.cursor/skills/a/SKILL.md',
  kind: 'skill',
  tool: 'cursor',
  scope: 'global',
  owner: 'me',
  bytes: 100,
  alwaysOnTokens: 10,
  onDemandTokens: 20,
  duplicateGroup: null,
  mcpWriteTools: null,
  lastModified: '2026-01-01',
  decision: 'archive',
};

const applyMutate = vi.fn();
const restoreMutate = vi.fn();
const approvalMutate = vi.fn();
const scanMutate = vi.fn();

beforeEach(() => {
  useToggles.mockReturnValue({
    data: {
      items: [{ key: 'ecosystem.apply', mode: 'on', locked: false, setByLayer: 'personal' }],
    },
  });
  scanMutate.mockImplementation(
    (_request: unknown, options: { onSuccess: (value: unknown) => void }) => {
      options.onSuccess({ id: SCAN_ID });
    },
  );
  useStartEcosystemScan.mockReturnValue({ mutate: scanMutate, isPending: false });
  useEcosystemScan.mockImplementation((id: string | undefined) => ({
    data:
      id === undefined
        ? undefined
        : { id, scannedAt: '2026-01-01T00:00:00.000Z', entries: [entry] },
  }));
  useDecideEcosystemItems.mockReturnValue({ mutate: vi.fn() });
  applyMutate.mockResolvedValue({ applied: 1, archiveDate: '2026-02-03' });
  useApplyEcosystem.mockReturnValue({ mutateAsync: applyMutate });
  useRestoreEcosystem.mockReturnValue({ mutate: restoreMutate, isPending: false });
  approvalMutate.mockResolvedValue({ id: APPROVAL_ID });
  useCreateApproval.mockReturnValue({ mutateAsync: approvalMutate });
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('EcosystemPage', () => {
  it('lists findings after a scan', async () => {
    const user = userEvent.setup();
    render(<EcosystemPage />);

    await user.click(screen.getByTestId('ecosystem-scan'));

    expect(screen.getByTestId('ecosystem-findings')).toHaveTextContent(entry.path);
  });

  it('applies through an ecosystem.apply approval and sends its id', async () => {
    const user = userEvent.setup();
    render(<EcosystemPage />);
    await user.click(screen.getByTestId('ecosystem-scan'));

    await user.click(screen.getByTestId('ecosystem-apply'));
    expect(screen.getByTestId('confirm-write-dialog')).toHaveTextContent('ecosystem.apply');
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));

    await waitFor(() => {
      expect(applyMutate).toHaveBeenCalledWith({ approvalId: APPROVAL_ID });
    });
    expect(approvalMutate.mock.calls[0]?.[0]).toMatchObject({ action: 'ecosystem.apply' });
    expect(await screen.findByTestId('ecosystem-restore-2026-02-03')).toBeInTheDocument();
  });

  it('keeps Apply disabled while the apply toggle is off', async () => {
    useToggles.mockReturnValue({ data: { items: [] } });
    const user = userEvent.setup();
    render(<EcosystemPage />);
    await user.click(screen.getByTestId('ecosystem-scan'));

    expect(screen.getByTestId('ecosystem-apply')).toBeDisabled();
  });

  it('restores with a plain confirmation, no approval request and an audit statement', async () => {
    const user = userEvent.setup();
    render(<EcosystemPage />);
    await user.type(screen.getByTestId('ecosystem-restore-date'), '2026-02-03');

    await user.click(screen.getByTestId('ecosystem-restore-manual'));
    expect(screen.getByTestId('ecosystem-restore-dialog')).toHaveTextContent(
      'recorded in the audit log',
    );
    await user.click(screen.getByTestId('ecosystem-restore-confirm'));

    expect(restoreMutate.mock.calls[0]?.[0]).toEqual({ date: '2026-02-03' });
    expect(approvalMutate).not.toHaveBeenCalled();
    expect(screen.queryByTestId('confirm-write-dialog')).toBeNull();
  });
});
