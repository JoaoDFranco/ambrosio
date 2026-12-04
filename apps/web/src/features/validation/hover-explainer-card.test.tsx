// SPDX-License-Identifier: Apache-2.0
/** Behaviour tests for the code hover explainer card. */

import { err, ok } from '@ambrosio/kernel';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { ApiClient } from '../../api/client';
import type * as clientModule from '../../api/client';
import { WorkspaceSlugProvider } from '../../api/workspace';
import { HoverExplainerCard } from './hover-explainer-card';

const postMock = vi.fn();

vi.mock('../../api/client', async () => {
  const actual: typeof clientModule = await vi.importActual('../../api/client');
  return {
    ...actual,
    createApiClient: () =>
      ({
        get: vi.fn(),
        post: postMock as ApiClient['post'],
        put: vi.fn(),
        patch: vi.fn(),
        delete: vi.fn(),
      }) satisfies ApiClient,
  };
});

const request = {
  repoSlug: 'app',
  filePath: 'src/a.ts',
  blobSha: 'abc123',
  astNodeRange: { startByte: 10, endByte: 40 },
};

const payload = {
  ...request,
  astNodeRange: { startLine: 1, startCol: 0, endLine: 3, endCol: 1 },
  symbol: 'loadUser',
  latencyMs: 3,
  what: {
    summarySte100: 'Loads a user by id.',
    signature: 'loadUser(id: string): User',
    microExample: 'loadUser("a")',
    docRefs: [],
  },
  why: {
    specClause: 'Users load lazily',
    governingUnits: [],
    callers: ['a', 'b'],
    callees: ['c'],
    blastRadiusSummary: 'Touches two callers.',
  },
  actions: { canSteerPatch: false, canLockAsPreference: true },
};

function Harness({ files }: { files: readonly (typeof request)[] }): React.JSX.Element {
  const [index, setIndex] = useState(0);
  return (
    <>
      <button
        type="button"
        onClick={() => {
          setIndex((value) => (value + 1) % files.length);
        }}
      >
        next
      </button>
      <HoverExplainerCard request={files[index]} />
    </>
  );
}

function renderCard(ui: React.JSX.Element): void {
  render(
    <WorkspaceSlugProvider slug="demo">
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        {ui}
      </QueryClientProvider>
    </WorkspaceSlugProvider>,
  );
}

beforeEach(() => {
  postMock.mockReset();
  postMock.mockImplementation((path: string) => {
    if (path === '/code/hover-explain') {
      return Promise.resolve(ok(payload));
    }
    if (path === '/code/hover-explain/lock-preference') {
      return Promise.resolve(
        ok({ proposalId: '018f0000-0000-7000-8000-000000000001', status: 'staged' }),
      );
    }
    return Promise.resolve(err({ status: 500, code: 'internal_error', title: 'Unexpected' }));
  });
});

describe('HoverExplainerCard', () => {
  it('shows the WHAT tab first and switches to WHY', async () => {
    renderCard(<HoverExplainerCard request={request} />);
    expect(await screen.findByText('loadUser(id: string): User')).toBeInTheDocument();
    await userEvent.click(screen.getByTestId('hover-tab-why'));
    expect(await screen.findByText('Touches two callers.')).toBeInTheDocument();
  });

  it('reads the explainer once per range and answers a repeated hover from the cache', async () => {
    const other = { ...request, filePath: 'src/b.ts' };
    renderCard(<Harness files={[request, other]} />);
    await screen.findByTestId('hover-headline');
    await userEvent.click(screen.getByRole('button', { name: 'next' }));
    await waitFor(() => {
      expect(postMock).toHaveBeenCalledTimes(2);
    });
    await userEvent.click(screen.getByRole('button', { name: 'next' }));
    await screen.findByTestId('hover-headline');
    expect(postMock).toHaveBeenCalledTimes(2);
  });

  it('sends no follow-up request until the user clicks', async () => {
    renderCard(<HoverExplainerCard request={request} />);
    await screen.findByTestId('hover-headline');
    expect(postMock.mock.calls.map((call) => call[0] as string)).toEqual(['/code/hover-explain']);
    await userEvent.click(screen.getByTestId('hover-ask'));
    expect(screen.getByTestId('hover-chat')).toBeInTheDocument();
    expect(postMock).toHaveBeenCalledTimes(1);
  });

  it('posts the preference lock and reports the proposal created for review', async () => {
    renderCard(<HoverExplainerCard request={request} />);
    await screen.findByTestId('hover-headline');
    await userEvent.click(screen.getByTestId('hover-lock'));
    await waitFor(() => {
      expect(postMock.mock.calls.map((call) => call[0] as string)).toContain(
        '/code/hover-explain/lock-preference',
      );
    });
    expect(await screen.findByText(/was created for review/)).toBeInTheDocument();
    const lockCall = postMock.mock.calls.find(
      (call) => call[0] === '/code/hover-explain/lock-preference',
    );
    expect((lockCall?.[1] as { body: Record<string, unknown> }).body).toMatchObject({
      cardId: 'app:src/a.ts@abc123:10-40',
    });
  });

  it('renders nothing without a range', () => {
    renderCard(<HoverExplainerCard request={undefined} />);
    expect(screen.queryByTestId('hover-card')).toBeNull();
    expect(postMock).not.toHaveBeenCalled();
  });
});
