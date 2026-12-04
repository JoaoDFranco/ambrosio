// SPDX-License-Identifier: Apache-2.0
/** Behaviour tests for the ingest screen. */

import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { IngestPage } from './ingest-page';

const hooks = vi.hoisted(() => ({
  useIngest: vi.fn(),
  useIngestProposals: vi.fn(),
}));

vi.mock('../../api/hooks/knowledge', () => hooks);

const ingest = vi.fn();
const SECRET_TEXT = 'the vault combination is 12-34-56';

function renderPage(): void {
  render(
    <MemoryRouter>
      <IngestPage />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  hooks.useIngest.mockReturnValue({ mutateAsync: ingest, isPending: false });
  hooks.useIngestProposals.mockReturnValue({ data: undefined });
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('IngestPage', () => {
  it('shows the three input tabs', () => {
    renderPage();
    expect(screen.getByTestId('ingest-tab-form')).toBeInTheDocument();
    expect(screen.getByTestId('ingest-tab-upload')).toBeInTheDocument();
    expect(screen.getByTestId('ingest-tab-paste')).toBeInTheDocument();
  });

  it('keeps Submit disabled until there is content', async () => {
    const user = userEvent.setup();
    renderPage();
    expect(screen.getByTestId('ingest-submit')).toBeDisabled();
    await user.type(screen.getByTestId('ingest-form-body'), 'hello');
    expect(screen.getByTestId('ingest-submit')).toBeEnabled();
  });

  it('submits pasted text as a file and lists the resulting proposals', async () => {
    const user = userEvent.setup();
    ingest.mockResolvedValue({ id: 'ing-1', status: 'running', startedAt: '2026-01-01T00:00:00Z' });
    hooks.useIngestProposals.mockImplementation((id: string | undefined) => ({
      data:
        id === 'ing-1'
          ? {
              pages: [
                {
                  items: [
                    {
                      id: 'prop-1',
                      proposal: { target: 'team/new-unit', rationale: 'from the note' },
                    },
                  ],
                },
              ],
            }
          : undefined,
    }));
    renderPage();
    await user.click(screen.getByTestId('ingest-tab-paste'));
    await user.type(screen.getByTestId('ingest-paste'), 'plain notes');
    await user.click(screen.getByTestId('ingest-submit'));
    await waitFor(() => {
      expect(screen.getByTestId('ingest-status')).toHaveTextContent('running');
    });
    const variables = ingest.mock.calls[0]?.[0] as { file: File };
    expect(variables.file).toBeInstanceOf(File);
    expect(variables.file.name).toBe('pasted.md');
    expect(variables.file.size).toBe('plain notes'.length);
    const row = screen.getByTestId('ingest-proposal-prop-1');
    expect(row.querySelector('a')).toHaveAttribute(
      'href',
      expect.stringContaining('brain/proposals'),
    );
  });

  it('refuses restricted content with a reason and never echoes the submitted text', async () => {
    const user = userEvent.setup();
    ingest.mockRejectedValue({
      status: 422,
      code: 'validation_failed',
      title: 'Content is restricted',
    });
    renderPage();
    await user.click(screen.getByTestId('ingest-tab-paste'));
    await user.type(screen.getByTestId('ingest-paste'), SECRET_TEXT);
    await user.click(screen.getByTestId('ingest-submit'));
    const alert = await screen.findByTestId('ingest-restricted');
    expect(alert).toHaveTextContent('restricted');
    expect(document.body.textContent).not.toContain(SECRET_TEXT);
    expect(screen.queryByDisplayValue(SECRET_TEXT)).toBeNull();
  });

  it('shows a generic error for other failures', async () => {
    const user = userEvent.setup();
    ingest.mockRejectedValue({ status: 500, code: 'unavailable', title: 'Down' });
    renderPage();
    await user.type(screen.getByTestId('ingest-form-body'), 'content');
    await user.click(screen.getByTestId('ingest-submit'));
    expect(await screen.findByTestId('ingest-error')).toBeInTheDocument();
    expect(screen.queryByTestId('ingest-restricted')).toBeNull();
  });
});
