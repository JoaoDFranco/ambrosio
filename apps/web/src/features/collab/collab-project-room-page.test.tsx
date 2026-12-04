// SPDX-License-Identifier: Apache-2.0
/** Behaviour and accessibility tests for the collaborative project room. */

import { hashPayload } from '@ambrosio/kernel';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import axe from 'axe-core';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { aclRevision, CollabProjectRoomPage, sortRules } from './collab-project-room-page';

const hooks = vi.hoisted(() => ({
  useCollabRoom: vi.fn(),
  useCollabMembers: vi.fn(),
  useCollabAudit: vi.fn(),
  usePutCollabAcl: vi.fn(),
  useAcquireCollabLease: vi.fn(),
  useReleaseCollabLease: vi.fn(),
  useChatSession: vi.fn(),
  useCreateApproval: vi.fn(),
}));

vi.mock('../../api/hooks/federation-v2', () => ({
  useCollabRoom: hooks.useCollabRoom,
  useCollabMembers: hooks.useCollabMembers,
  useCollabAudit: hooks.useCollabAudit,
  usePutCollabAcl: hooks.usePutCollabAcl,
  useAcquireCollabLease: hooks.useAcquireCollabLease,
  useReleaseCollabLease: hooks.useReleaseCollabLease,
}));
vi.mock('../../api/hooks/platform', () => ({ useCreateApproval: hooks.useCreateApproval }));
vi.mock('../../components/ai/use-chat-session', () => ({ useChatSession: hooks.useChatSession }));

const putAcl = vi.fn();
const acquire = vi.fn();
const createApproval = vi.fn();
const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);

const entries = [
  {
    seq: 1,
    projectId: 'project-1',
    kind: 'member_change',
    humanSponsorId: 'sponsor-1',
    agentPackageKey: null,
    payload: {},
    at: '2026-01-01T00:00:00Z',
    prevEntryHash: '0'.repeat(64),
    entryHash: HASH_A,
  },
  {
    seq: 2,
    projectId: 'project-1',
    kind: 'agent_run',
    humanSponsorId: 'sponsor-1',
    agentPackageKey: 'team/reviewer',
    payload: {},
    at: '2026-01-02T00:00:00Z',
    prevEntryHash: HASH_A,
    entryHash: HASH_B,
  },
];

function renderPage(): ReturnType<typeof render> {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={['/collab/room-1']}>
        <Routes>
          <Route path="/collab/:roomId" element={<CollabProjectRoomPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  putAcl.mockResolvedValue({ roomId: 'room-1', revision: 1, rules: [] });
  acquire.mockResolvedValue({
    id: 'lease-1',
    projectId: 'project-1',
    memberId: 'member-1',
    repoSlug: 'api',
    fileGlobs: ['src/**'],
    astSymbols: [],
    dbTables: [],
    acquiredAt: '2026-01-01T00:00:00Z',
    expiresAt: '2026-01-01T01:00:00Z',
  });
  createApproval.mockResolvedValue({ id: 'approval-acl' });
  hooks.useCreateApproval.mockReturnValue({ mutateAsync: createApproval });
  hooks.usePutCollabAcl.mockReturnValue({ mutateAsync: putAcl, isPending: false });
  hooks.useAcquireCollabLease.mockReturnValue({ mutateAsync: acquire, isPending: false });
  hooks.useReleaseCollabLease.mockReturnValue({ mutateAsync: vi.fn() });
  hooks.useChatSession.mockReturnValue({
    messages: [],
    status: 'idle',
    error: undefined,
    send: vi.fn(),
    cancel: vi.fn(),
  });
  hooks.useCollabRoom.mockReturnValue({
    isLoading: false,
    isError: false,
    data: {
      id: 'room-1',
      projectSlug: 'demo',
      title: 'Parser room',
      memberCount: 2,
      createdAt: '2026-01-01T00:00:00Z',
    },
  });
  hooks.useCollabMembers.mockReturnValue({
    data: {
      items: [
        { memberId: 'member-1', role: 'owner', addedAt: '2026-01-01T00:00:00Z' },
        { memberId: 'member-2', role: 'reviewer', addedAt: '2026-01-01T00:00:00Z' },
      ],
      nextCursor: null,
    },
  });
  hooks.useCollabAudit.mockReturnValue({
    isFetching: false,
    refetch: vi.fn(),
    data: { entries, nextCursor: null, chain: { verified: true, brokenAtSeq: null } },
  });
});

afterEach(() => {
  vi.clearAllMocks();
});

describe('CollabProjectRoomPage', () => {
  it('lists members with roles and no scores', () => {
    renderPage();
    const members = screen.getByTestId('collab-members');
    expect(members).toHaveTextContent('member-1');
    expect(members).toHaveTextContent('owner');
    expect(members).toHaveTextContent('reviewer');
    expect(members).not.toHaveTextContent(/score|rank/i);
  });

  it('renders an acquired lease with its holder and expiry', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.type(screen.getByTestId('collab-lease-repo'), 'api');
    await user.type(screen.getByTestId('collab-lease-globs'), 'src/**');
    await user.click(screen.getByTestId('collab-lease-acquire'));
    const lease = await screen.findByTestId('collab-lease-lease-1');
    expect(lease).toHaveTextContent('Held by member-1');
    expect(lease).toHaveTextContent('Expires 2026-01-01T01:00:00Z');
  });

  it('shows brought agents with the intersected-access note', () => {
    renderPage();
    const agents = screen.getByTestId('collab-agents');
    expect(agents).toHaveTextContent('team/reviewer');
    expect(agents).toHaveTextContent('one turn per mention');
  });

  it('saves access rules through a collab.acl.update approval bound to the rule hash', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.clear(screen.getByTestId('collab-acl-principal'));
    await user.type(screen.getByTestId('collab-acl-principal'), 'role:reader');
    await user.selectOptions(screen.getByTestId('collab-acl-effect'), 'deny');
    await user.type(screen.getByTestId('collab-acl-pattern'), 'secrets/**');
    await user.click(screen.getByTestId('collab-acl-add'));
    await user.click(screen.getByTestId('collab-acl-save'));
    const dialog = await screen.findByTestId('confirm-write-dialog');
    expect(dialog).toHaveTextContent('collab.acl.update');
    expect(dialog).toHaveTextContent('+ deny role:reader on path secrets/**: read');
    await user.click(screen.getByRole('button', { name: 'Confirm' }));
    const rules = [
      {
        principal: 'role:reader',
        effect: 'deny',
        resourceKind: 'path',
        pattern: 'secrets/**',
        permissions: ['read'],
      },
    ];
    const payload = { projectId: 'project-1', rules };
    await waitFor(() => {
      expect(putAcl).toHaveBeenCalledWith({
        roomId: 'room-1',
        request: {
          rules,
          baseRevision: 0,
          payloadHash: hashPayload(payload),
          approvalId: 'approval-acl',
        },
      });
    });
    expect(createApproval).toHaveBeenCalledWith({ action: 'collab.acl.update', payload });
  });

  it('keeps access rules unsaveable while the project id is unknown', () => {
    hooks.useCollabAudit.mockReturnValue({
      isFetching: false,
      refetch: vi.fn(),
      data: { entries: [], nextCursor: null, chain: { verified: true, brokenAtSeq: null } },
    });
    renderPage();
    expect(screen.getByTestId('collab-acl-save')).toBeDisabled();
    expect(screen.getByTestId('collab-acl-unknown-project')).toBeInTheDocument();
  });

  it('shows the ledger with sponsors and agent packages and the chain result', () => {
    renderPage();
    expect(screen.getByTestId('collab-entry-2')).toHaveTextContent('via team/reviewer');
    expect(screen.getByTestId('collab-entry-1')).toHaveTextContent('by sponsor-1');
    expect(screen.getByTestId('collab-chain-status')).toHaveTextContent('Chain verified');
  });

  it('reports the entry where a chain breaks', () => {
    hooks.useCollabAudit.mockReturnValue({
      isFetching: false,
      refetch: vi.fn(),
      data: { entries, nextCursor: null, chain: { verified: false, brokenAtSeq: 2 } },
    });
    renderPage();
    expect(screen.getByTestId('collab-chain-status')).toHaveTextContent('Chain broken at entry 2');
  });

  it('orders rules deterministically and counts rule updates as the revision', () => {
    const a: Parameters<typeof sortRules>[0][number] = {
      principal: 'role:reader',
      effect: 'allow',
      resourceKind: 'path',
      pattern: 'a',
      permissions: ['read'],
    };
    const b = { ...a, effect: 'deny' as const };
    expect(sortRules([b, a])).toEqual(sortRules([a, b]));
    expect(aclRevision([{ ...entries[0], kind: 'acl_update' }, entries[1]] as never)).toBe(1);
  });

  it('has no WCAG 2.2 A or AA violations', async () => {
    const { container } = renderPage();
    const results = await axe.run(container, {
      runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'] },
      // jsdom cannot compute colour contrast; the browser accessibility suite covers it.
      rules: { 'color-contrast': { enabled: false } },
    });
    expect(
      results.violations.map(
        (violation) =>
          `${violation.id}: ${violation.nodes.map((node) => node.target.join(' ')).join(', ')}`,
      ),
    ).toEqual([]);
  });
});
