// SPDX-License-Identifier: Apache-2.0
/** Behaviour tests for the exports screen: confidential gating and the absent restricted option. */

import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { EXPORT_CEILINGS, ExportsPage } from './exports-page';

const useToggles = vi.hoisted(() => vi.fn());
const useCreateExport = vi.hoisted(() => vi.fn());
const useExports = vi.hoisted(() => vi.fn());
const useBackups = vi.hoisted(() => vi.fn());
const useCreateBackup = vi.hoisted(() => vi.fn());
const useCreateApproval = vi.hoisted(() => vi.fn());

vi.mock('../../api/hooks/platform', () => ({
  useToggles,
  useCreateExport,
  useExports,
  useBackups,
  useCreateBackup,
  useCreateApproval,
}));

const APPROVAL_ID = '77777777-7777-4777-8777-777777777777';
const exportMutate = vi.fn();
const exportMutateAsync = vi.fn();
const approvalMutate = vi.fn();

function togglesWith(mode: string): void {
  useToggles.mockReturnValue({
    data: {
      items: [{ key: 'export.allowConfidential', mode, locked: false, setByLayer: 'personal' }],
    },
  });
}

beforeAll(() => {
  HTMLElement.prototype.hasPointerCapture = (): boolean => false;
  HTMLElement.prototype.setPointerCapture = (): void => {};
  HTMLElement.prototype.releasePointerCapture = (): void => {};
  Element.prototype.scrollIntoView = (): void => {};
});

beforeEach(() => {
  togglesWith('on');
  useCreateExport.mockReturnValue({
    mutate: exportMutate,
    mutateAsync: exportMutateAsync,
    isPending: false,
  });
  exportMutateAsync.mockResolvedValue({ id: 'e1', status: 'done' });
  useExports.mockReturnValue({ data: { pages: [{ items: [] }] } });
  useBackups.mockReturnValue({
    data: {
      pages: [
        {
          items: [
            {
              id: 'b1',
              path: '/backups/b1.tar',
              sizeBytes: 10,
              sha256: 'a'.repeat(64),
              createdAt: '2026-01-01T00:00:00.000Z',
            },
          ],
        },
      ],
    },
  });
  useCreateBackup.mockReturnValue({
    mutate: vi.fn(),
    isPending: false,
    isError: false,
    error: null,
  });
  approvalMutate.mockResolvedValue({ id: APPROVAL_ID });
  useCreateApproval.mockReturnValue({ mutateAsync: approvalMutate });
});

afterEach(() => {
  vi.clearAllMocks();
});

async function chooseConfidential(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  await user.click(within(screen.getByTestId('export-ceiling')).getByRole('combobox'));
  await user.click(await screen.findByRole('option', { name: /Up to confidential/ }));
}

describe('ExportsPage', () => {
  it('never offers a restricted ceiling', async () => {
    const user = userEvent.setup();
    render(<ExportsPage />);

    expect(EXPORT_CEILINGS).not.toContain('restricted');
    await user.click(within(screen.getByTestId('export-ceiling')).getByRole('combobox'));
    expect(await screen.findByRole('option', { name: 'Public only' })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: /restricted/i })).toBeNull();
  });

  it('exports public content without an approval', async () => {
    const user = userEvent.setup();
    render(<ExportsPage />);

    await user.click(screen.getByTestId('export-create'));

    expect(exportMutate.mock.calls[0]?.[0]).toMatchObject({
      kind: 'knowledge',
      targetVisibility: 'public',
    });
    expect(approvalMutate).not.toHaveBeenCalled();
  });

  it('blocks a confidential export while the confidential toggle is off', async () => {
    togglesWith('off');
    const user = userEvent.setup();
    render(<ExportsPage />);

    await chooseConfidential(user);

    expect(screen.getByTestId('export-create')).toBeDisabled();
    expect(screen.getByTestId('export-confidential-off')).toBeInTheDocument();
  });

  it('requires an export.confidential approval for a confidential export', async () => {
    const user = userEvent.setup();
    render(<ExportsPage />);
    await chooseConfidential(user);

    await user.click(screen.getByTestId('export-create'));
    expect(screen.getByTestId('confirm-write-dialog')).toHaveTextContent('export.confidential');
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }));

    await waitFor(() => {
      expect(exportMutateAsync).toHaveBeenCalledTimes(1);
    });
    expect(approvalMutate.mock.calls[0]?.[0]).toMatchObject({ action: 'export.confidential' });
    expect(exportMutateAsync.mock.calls[0]?.[0]).toMatchObject({ approvalId: APPROVAL_ID });
  });

  it('lists backups with a copyable path', () => {
    render(<ExportsPage />);

    expect(screen.getByTestId('backup-list')).toHaveTextContent('/backups/b1.tar');
    expect(screen.getByTestId('backup-copy-path-b1')).toBeInTheDocument();
  });
});
