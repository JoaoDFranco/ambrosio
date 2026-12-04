// SPDX-License-Identifier: Apache-2.0
/** Behaviour tests for the spec studio. */

import { sha256Hex } from '@ambrosio/kernel';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { dedupeCards, EgmSpecStudio } from './egm-spec-studio';

const hooks = vi.hoisted(() => ({
  useRunEgmCommand: vi.fn(),
  useEgmJob: vi.fn(),
  useEgmJobEvents: vi.fn(),
  useEgmDriftReport: vi.fn(),
}));

vi.mock('../../api/hooks/projects-v2', () => hooks);

const SESSION = '018f1234-5678-7890-abcd-ef1234567890';
const run = vi.fn();

const finding = (id: string, clauseId: string, kind: string): Record<string, unknown> => ({
  type: 'finding',
  jobId: 'job-review',
  detail: JSON.stringify({
    clauseId,
    kind,
    severity: 'high',
    findingIds: [id],
    L0: `Headline ${clauseId}`,
    L1: `Summary ${clauseId}`,
    L2: [{ text: `Source ${id}` }],
  }),
});

function renderPage(): void {
  render(
    <MemoryRouter initialEntries={['/projects/demo/spec']}>
      <Routes>
        <Route path="/projects/:projectSlug/spec" element={<EgmSpecStudio />} />
      </Routes>
    </MemoryRouter>,
  );
}

async function reachReview(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  await user.type(screen.getByTestId('egm-work-item'), 'item-1');
  await user.type(screen.getByTestId('egm-repo'), 'api');
  await user.click(screen.getByTestId('egm-run-bootstrap'));
  await user.click(await screen.findByTestId('egm-run-draft'));
  await user.type(await screen.findByTestId('egm-spec'), 'Spec body');
  await user.type(screen.getByTestId('egm-files'), 'src/a.ts');
  await user.click(screen.getByTestId('egm-run-review'));
}

beforeEach(() => {
  run.mockImplementation(({ command }: { command: string }) =>
    Promise.resolve({ id: `job-${command}`, command, sessionId: SESSION, status: 'queued' }),
  );
  hooks.useRunEgmCommand.mockReturnValue({ mutateAsync: run, isPending: false });
  hooks.useEgmJob.mockImplementation((id: string | undefined) => ({
    data:
      id === undefined
        ? undefined
        : {
            id,
            command: id.replace('job-', ''),
            status: 'succeeded',
            sessionId: SESSION,
            errorCode: null,
          },
  }));
  hooks.useEgmJobEvents.mockImplementation((id: string | undefined) =>
    id === 'job-review'
      ? [finding('f1', 'c1', 'gap'), finding('f2', 'c1', 'gap'), finding('f3', 'c2', 'risk')]
      : [],
  );
  hooks.useEgmDriftReport.mockReturnValue({ data: undefined });
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('dedupeCards', () => {
  it('merges findings of one clause and kind into a single card', () => {
    const cards = dedupeCards([finding('f1', 'c1', 'gap'), finding('f2', 'c1', 'gap')] as never);
    expect(cards).toHaveLength(1);
    expect(cards[0]?.findingIds).toEqual(['f1', 'f2']);
  });
});

describe('EgmSpecStudio', () => {
  it('shows the five stages in order', () => {
    renderPage();
    for (const index of [1, 2, 3, 4, 5]) {
      expect(screen.getByTestId(`egm-stage-${index}`)).toBeInTheDocument();
    }
    expect(screen.getByTestId('egm-stage-1')).toHaveAttribute('aria-current', 'step');
  });

  it('turns review findings into one decision card per clause', async () => {
    const user = userEvent.setup();
    renderPage();
    await reachReview(user);
    expect(await screen.findByTestId('egm-decision-f1')).toHaveTextContent('Headline c1');
    expect(screen.getByTestId('egm-decision-f3')).toBeInTheDocument();
    expect(screen.queryByTestId('egm-decision-f2')).not.toBeInTheDocument();
    await user.click(screen.getAllByRole('button', { name: 'More' })[0] as HTMLElement);
    expect(screen.getByTestId('egm-decision-f1')).toHaveTextContent('Summary c1');
  });

  it('locks the spec with its SHA-256 once every card is decided', async () => {
    const user = userEvent.setup();
    renderPage();
    await reachReview(user);
    await screen.findByTestId('egm-decision-f1');
    expect(screen.getByTestId('egm-lock')).toBeDisabled();
    await user.click(screen.getByTestId('egm-decision-f1-accepted'));
    await user.click(screen.getByTestId('egm-decision-f3-rejected'));
    await user.click(screen.getByTestId('egm-lock'));
    const sha = sha256Hex('Spec body');
    await waitFor(() => {
      expect(run).toHaveBeenLastCalledWith({
        command: 'resolve',
        request: {
          sessionId: SESSION,
          specSha256: sha,
          decisions: [
            { findingId: 'f1', outcome: 'accepted' },
            { findingId: 'f2', outcome: 'accepted' },
            { findingId: 'f3', outcome: 'rejected' },
          ],
        },
      });
    });
    expect(await screen.findByTestId('egm-locked-sha')).toHaveTextContent(sha);
  });

  it('shows no lock when the resolve job fails', async () => {
    const user = userEvent.setup();
    hooks.useEgmJob.mockImplementation((id: string | undefined) => ({
      data:
        id === undefined
          ? undefined
          : {
              id,
              command: id.replace('job-', ''),
              status: id === 'job-resolve' ? 'failed' : 'succeeded',
              sessionId: SESSION,
              errorCode: id === 'job-resolve' ? 'resolve_failed' : null,
            },
    }));
    renderPage();
    await reachReview(user);
    await screen.findByTestId('egm-decision-f1');
    await user.click(screen.getByTestId('egm-decision-f1-accepted'));
    await user.click(screen.getByTestId('egm-decision-f3-rejected'));
    await user.click(screen.getByTestId('egm-lock'));
    expect(await screen.findByTestId('egm-error')).toHaveTextContent('resolve stage failed');
    expect(screen.queryByTestId('egm-locked-sha')).not.toBeInTheDocument();
  });

  it('locks a clean review with no findings', async () => {
    const user = userEvent.setup();
    hooks.useEgmJobEvents.mockImplementation(() => []);
    renderPage();
    await reachReview(user);
    expect(await screen.findByTestId('egm-lock')).toBeEnabled();
    await user.click(screen.getByTestId('egm-lock'));
    expect(await screen.findByTestId('egm-locked-sha')).toHaveTextContent(sha256Hex('Spec body'));
  });

  it('reports a failed findings stream', async () => {
    const user = userEvent.setup();
    hooks.useEgmJobEvents.mockImplementation(
      (id: string | undefined, onError?: () => void): readonly never[] => {
        if (id === 'job-review') {
          queueMicrotask(() => {
            onError?.();
          });
        }
        return [];
      },
    );
    renderPage();
    await reachReview(user);
    expect(await screen.findByTestId('egm-error')).toHaveTextContent('findings stream failed');
  });

  it('lists unimplemented clauses and undocumented scope in the drift report', async () => {
    const user = userEvent.setup();
    hooks.useEgmDriftReport.mockReturnValue({
      data: {
        specSha256: 'a'.repeat(64),
        entries: [
          { kind: 'unimplemented', clauseId: 'c9', missingSymbols: ['parse'] },
          { kind: 'undocumented_scope', symbol: 'extra', symbolKind: 'function', path: 'src/x.ts' },
        ],
      },
    });
    renderPage();
    await user.click(screen.getByTestId('egm-stage-5'));
    expect(screen.getByTestId('egm-drift-unimplemented')).toHaveTextContent('c9: parse');
    expect(screen.getByTestId('egm-drift-undocumented')).toHaveTextContent('extra in src/x.ts');
  });
});
