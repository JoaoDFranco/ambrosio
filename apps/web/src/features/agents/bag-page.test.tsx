// SPDX-License-Identifier: Apache-2.0
import { hashPayload } from '@ambrosio/kernel';
import type { KnowledgeReference } from '@ambrosio/schemas';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { BagPage } from './bag-page';

const hooks = vi.hoisted(() => ({
  useAgentBag: vi.fn(),
  useCreateKnowledgeReference: vi.fn(),
  usePackageBagDecision: vi.fn(),
  useCreateApproval: vi.fn(),
}));

vi.mock('../../api/hooks/blueprints', () => ({
  useAgentBag: hooks.useAgentBag,
  useCreateKnowledgeReference: hooks.useCreateKnowledgeReference,
  usePackageBagDecision: hooks.usePackageBagDecision,
}));
vi.mock('../../api/hooks/platform', () => ({ useCreateApproval: hooks.useCreateApproval }));

const APPROVAL_ID = '88888888-8888-4888-8888-888888888888';
const REFERENCE_ID = '99999999-9999-4999-8999-999999999999';

const decideMutate = vi.fn();
const createMutate = vi.fn();
const approvalMutate = vi.fn();

function reference(overrides: Record<string, unknown> = {}): KnowledgeReference {
  return {
    id: REFERENCE_ID,
    key: 'core/ref/prefer-small-diffs@r2',
    agents: ['core/reviewer'],
    layer: 'team',
    kind: 'convention',
    body: 'Prefer small diffs.',
    pointers: [],
    appliesWhen: {},
    origin: 'human',
    status: 'active',
    weight: 0.5,
    usage: { injected: 0, cited: 0 },
    source: { kind: 'manual' },
    ...overrides,
  } as unknown as KnowledgeReference;
}

function setup(items: readonly KnowledgeReference[]): void {
  hooks.useAgentBag.mockReturnValue({
    data: { pages: [{ items, nextCursor: null }] },
    isError: false,
  });
  render(
    <MemoryRouter>
      <BagPage agentKey="core/reviewer" />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  decideMutate.mockResolvedValue({});
  createMutate.mockResolvedValue({});
  approvalMutate.mockResolvedValue({ id: APPROVAL_ID });
  hooks.usePackageBagDecision.mockReturnValue({ mutateAsync: decideMutate });
  hooks.useCreateKnowledgeReference.mockReturnValue({
    mutateAsync: createMutate,
    isPending: false,
  });
  hooks.useCreateApproval.mockReturnValue({ mutateAsync: approvalMutate });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('BagPage', () => {
  it('groups rows by layer', () => {
    setup([
      reference(),
      reference({ key: 'core/ref/public-one@r1', layer: 'public', body: 'Public row.' }),
    ]);
    expect(
      within(screen.getByTestId('bag-layer-team')).getByTestId(
        'bag-row-core/ref/prefer-small-diffs@r2',
      ),
    ).toBeInTheDocument();
    expect(
      within(screen.getByTestId('bag-layer-public')).getByTestId('bag-row-core/ref/public-one@r1'),
    ).toBeInTheDocument();
    expect(
      within(screen.getByTestId('bag-layer-personal')).getByText('No rows in this layer.'),
    ).toBeInTheDocument();
  });

  it('shows only the pull request reference and merge SHA for an exemplar', () => {
    const sha = 'b'.repeat(40);
    setup([
      reference({
        key: 'core/ref/example@r1',
        kind: 'exemplar',
        body: 'SECRET-BODY-TEXT',
        pointers: [
          { kind: 'pr', ref: 'acme/web#12', mergedSha: sha },
          { kind: 'code', repo: 'acme/web', path: 'src/a.ts', sha },
        ],
      }),
    ]);
    const exemplar = screen.getByTestId('bag-exemplar-core/ref/example@r1');
    expect(exemplar).toHaveTextContent('acme/web#12');
    expect(exemplar).toHaveTextContent(sha);
    expect(exemplar).not.toHaveTextContent('src/a.ts');
    expect(screen.queryByText('SECRET-BODY-TEXT')).not.toBeInTheDocument();
  });

  it('warns that rules belong in policy bundles when a note uses normative wording', async () => {
    const user = userEvent.setup();
    setup([]);
    expect(screen.queryByTestId('bag-note-warning')).not.toBeInTheDocument();
    await user.type(screen.getByTestId('bag-note-input'), 'Reviewers must always run the tests');
    expect(screen.getByTestId('bag-note-warning')).toHaveTextContent('policy bundles');
  });

  it('warns on an existing note that reads like a rule', () => {
    setup([
      reference({ key: 'core/ref/note-one@r1', kind: 'note', body: 'You must never merge.' }),
    ]);
    expect(screen.getByTestId('bag-row-warning-core/ref/note-one@r1')).toHaveTextContent(
      'policy bundles',
    );
  });

  it('saves a human note into the chosen layer', async () => {
    const user = userEvent.setup();
    setup([]);
    await user.type(screen.getByTestId('bag-note-input'), 'Check the migration order');
    await user.click(screen.getByTestId('bag-note-save'));
    await waitFor(() =>
      expect(createMutate).toHaveBeenCalledWith({
        key: 'core/reviewer',
        layer: 'personal',
        kind: 'note',
        body: 'Check the migration order',
        pointers: [],
        appliesWhen: {},
        source: { kind: 'my_note' },
      }),
    );
  });

  it('records a retire decision through an approval bound to the row revision', async () => {
    const user = userEvent.setup();
    setup([reference()]);
    await user.click(screen.getByTestId('bag-retire-core/ref/prefer-small-diffs@r2'));
    const dialog = await screen.findByTestId('confirm-write-dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(decideMutate).toHaveBeenCalled());
    expect(decideMutate.mock.calls[0]?.[0]).toMatchObject({
      key: 'core/reviewer',
      decision: 'retire',
      referenceId: REFERENCE_ID,
      baseReferenceRev: 2,
      approvalId: APPROVAL_ID,
    });
    expect(approvalMutate).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'knowledge.accept' }),
    );
  });

  it('binds the approval to the bag decision hash in an entries payload', async () => {
    const user = userEvent.setup();
    setup([reference()]);
    await user.click(screen.getByTestId('bag-keep-core/ref/prefer-small-diffs@r2'));
    const dialog = await screen.findByTestId('confirm-write-dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(decideMutate).toHaveBeenCalled());
    const expectedHash = hashPayload({
      kind: 'bag_decision',
      referenceId: REFERENCE_ID,
      baseReferenceRev: 2,
      decision: 'accept',
      body: 'Prefer small diffs.',
      pointers: [],
      appliesWhen: {},
    });
    expect(approvalMutate).toHaveBeenCalledWith({
      action: 'knowledge.accept',
      payload: { entries: [{ referenceId: REFERENCE_ID, baseRev: 2, payloadHash: expectedHash }] },
    });
    expect(decideMutate.mock.calls[0]?.[0]).toMatchObject({ payloadHash: expectedHash });
  });

  it('disables hide for shared rows and explains why', () => {
    setup([reference()]);
    expect(screen.getByTestId('bag-hide-core/ref/prefer-small-diffs@r2')).toBeDisabled();
    expect(screen.getByTestId('bag-hide-note-core/ref/prefer-small-diffs@r2')).toHaveTextContent(
      'personal layer',
    );
  });

  it('allows hide on a personal row as a reject with a reason', async () => {
    const user = userEvent.setup();
    setup([reference({ layer: 'personal' })]);
    await user.click(screen.getByTestId('bag-hide-core/ref/prefer-small-diffs@r2'));
    const dialog = await screen.findByTestId('confirm-write-dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Confirm' }));
    await waitFor(() => expect(decideMutate).toHaveBeenCalled());
    expect(decideMutate.mock.calls[0]?.[0]).toMatchObject({
      decision: 'reject',
      reason: 'hidden for me',
    });
  });
});
