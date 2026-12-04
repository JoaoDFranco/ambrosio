// SPDX-License-Identifier: Apache-2.0
import { PACKAGE_CATEGORIES, type PackageCard } from '@ambrosio/schemas';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { VisualCataloguePage } from './visual-catalogue-page';

const hooks = vi.hoisted(() => ({
  usePackages: vi.fn(),
  useImportPackage: vi.fn(),
  useActivatePackage: vi.fn(),
  useTrustAgent: vi.fn(),
  useProposeAgent: vi.fn(),
  useExportAgent: vi.fn(),
  useCreateApproval: vi.fn(),
}));

vi.mock('../../api/hooks/packs', () => ({
  usePackages: hooks.usePackages,
  useImportPackage: hooks.useImportPackage,
  useActivatePackage: hooks.useActivatePackage,
}));
vi.mock('../../api/hooks/blueprints', () => ({
  useTrustAgent: hooks.useTrustAgent,
  useProposeAgent: hooks.useProposeAgent,
  useExportAgent: hooks.useExportAgent,
}));
vi.mock('../../api/hooks/platform', () => ({ useCreateApproval: hooks.useCreateApproval }));

const APPROVAL_ID = '77777777-7777-4777-8777-777777777777';

const importMutate = vi.fn();
const activateMutate = vi.fn();
const trustMutate = vi.fn();
const proposeMutate = vi.fn();
const exportMutate = vi.fn();
const approvalMutate = vi.fn();

function card(overrides: Partial<PackageCard> = {}): PackageCard {
  return {
    key: 'core/reviewer',
    version: '1.2.0',
    description: 'Reviews a change set.',
    category: 'Reviewer',
    featureTags: ['feature:review'],
    repoTags: ['repo:acme/web'],
    quarantineStatus: 'verified',
    activated: false,
    securityBadge: 'passed',
    liftBadge: 'evaluated',
    trust: 'trial',
    storageScope: 'brain',
    ...overrides,
  };
}

function mockPackages(items: readonly PackageCard[]): void {
  hooks.usePackages.mockReturnValue({
    data: { pages: [{ items, nextCursor: null }] },
    isLoading: false,
    isError: false,
  });
}

function renderPage(): void {
  render(
    <MemoryRouter>
      <VisualCataloguePage />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  importMutate.mockResolvedValue({
    status: 'quarantined',
    staged: ['acme/sample-agent'],
    rejected: [],
  });
  activateMutate.mockResolvedValue({});
  trustMutate.mockResolvedValue({});
  proposeMutate.mockResolvedValue({});
  exportMutate.mockResolvedValue({ path: '/tmp/out.ambpack', contentHash: 'sha256:x' });
  approvalMutate.mockResolvedValue({ id: APPROVAL_ID });
  hooks.useImportPackage.mockReturnValue({ mutateAsync: importMutate, isPending: false });
  hooks.useActivatePackage.mockReturnValue({ mutateAsync: activateMutate });
  hooks.useTrustAgent.mockReturnValue({ mutateAsync: trustMutate });
  hooks.useProposeAgent.mockReturnValue({ mutateAsync: proposeMutate });
  hooks.useExportAgent.mockReturnValue({ mutateAsync: exportMutate });
  hooks.useCreateApproval.mockReturnValue({ mutateAsync: approvalMutate });
  mockPackages([card()]);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('VisualCataloguePage', () => {
  it('renders a badge for every one of the eleven categories', () => {
    mockPackages(
      PACKAGE_CATEGORIES.map((category, index) => card({ key: `acme/agent-${index}`, category })),
    );
    renderPage();
    for (const slug of [
      'implementer',
      'reviewer',
      'planner',
      'investigator',
      'fixer',
      'debater-refuter',
      'communicator',
      'verifier',
      'teacher-rubber-duck',
      'synthesizer-curator',
      'automator',
    ]) {
      expect(screen.getByTestId(`catalogue-category-${slug}`)).toBeInTheDocument();
    }
  });

  it('switches between the grid and the table view', async () => {
    const user = userEvent.setup();
    renderPage();
    expect(screen.getByTestId('catalogue-grid')).toBeInTheDocument();
    await user.click(screen.getByTestId('catalogue-view-table'));
    expect(screen.getByTestId('catalogue-table')).toBeInTheDocument();
    expect(screen.queryByTestId('catalogue-grid')).not.toBeInTheDocument();
  });

  it('narrows the list with the category and quarantine filters', async () => {
    const user = userEvent.setup();
    mockPackages([
      card(),
      card({ key: 'acme/sample-agent', category: 'Fixer', quarantineStatus: 'blocked' }),
    ]);
    renderPage();
    expect(screen.getAllByTestId(/^catalogue-card-/)).toHaveLength(2);
    await user.selectOptions(screen.getByTestId('catalogue-filter-category'), 'Fixer');
    expect(screen.queryByTestId('catalogue-card-core/reviewer')).not.toBeInTheDocument();
    expect(screen.getByTestId('catalogue-card-acme/sample-agent')).toBeInTheDocument();
    await user.selectOptions(screen.getByTestId('catalogue-filter-category'), '');
    await user.selectOptions(screen.getByTestId('catalogue-filter-quarantine'), 'cleared');
    expect(screen.getByTestId('catalogue-card-core/reviewer')).toBeInTheDocument();
    expect(screen.queryByTestId('catalogue-card-acme/sample-agent')).not.toBeInTheDocument();
  });

  it('narrows the list by trust, storage scope and tags', async () => {
    const user = userEvent.setup();
    mockPackages([
      card(),
      card({
        key: 'acme/sample-agent',
        trust: 'trusted',
        storageScope: 'external_sidecar',
        featureTags: ['feature:ship'],
        repoTags: ['repo:acme/api'],
      }),
    ]);
    renderPage();
    await user.selectOptions(screen.getByTestId('catalogue-filter-trust'), 'trusted');
    expect(screen.getAllByTestId(/^catalogue-card-/)).toHaveLength(1);
    await user.selectOptions(screen.getByTestId('catalogue-filter-trust'), '');
    await user.selectOptions(screen.getByTestId('catalogue-filter-storage'), 'brain');
    expect(screen.getByTestId('catalogue-card-core/reviewer')).toBeInTheDocument();
    await user.selectOptions(screen.getByTestId('catalogue-filter-storage'), '');
    await user.selectOptions(screen.getByTestId('catalogue-filter-feature'), 'feature:ship');
    expect(screen.getByTestId('catalogue-card-acme/sample-agent')).toBeInTheDocument();
    await user.selectOptions(screen.getByTestId('catalogue-filter-feature'), '');
    await user.selectOptions(screen.getByTestId('catalogue-filter-repo'), 'repo:acme/web');
    expect(screen.getByTestId('catalogue-card-core/reviewer')).toBeInTheDocument();
    expect(screen.queryByTestId('catalogue-card-acme/sample-agent')).not.toBeInTheDocument();
  });

  it('disables activation with the reason for quarantined and rejected packages', () => {
    mockPackages([
      card({ key: 'acme/sample-agent', quarantineStatus: 'quarantined' }),
      card({
        key: 'core/reviewer',
        quarantineStatus: 'blocked',
        scan: {
          status: 'blocked',
          failedTier: 1,
          sarifSummary: { critical: 1, high: 0, medium: 0, low: 0 },
          tokenCount: null,
          duplicateSimilarity: null,
          lift: null,
        },
      }),
    ]);
    renderPage();
    expect(screen.getByTestId('catalogue-activate-acme/sample-agent')).toBeDisabled();
    expect(screen.getByTestId('catalogue-block-reason-acme/sample-agent')).toHaveTextContent(
      'Quarantined',
    );
    expect(screen.getByTestId('catalogue-activate-core/reviewer')).toBeDisabled();
    expect(screen.getByTestId('catalogue-block-reason-core/reviewer')).toHaveTextContent('tier 1');
    expect(screen.getByTestId('catalogue-tiers-core/reviewer')).toHaveTextContent('Tier 1 rules');
  });

  it('refuses a git import that has no pinned commit SHA', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.selectOptions(screen.getByTestId('catalogue-import-kind'), 'git');
    await user.type(
      screen.getByTestId('catalogue-import-ref'),
      'https://example.com/acme/agents.git',
    );
    await user.type(screen.getByTestId('catalogue-import-commit'), 'main');
    await user.click(screen.getByTestId('catalogue-import-submit'));
    expect(screen.getByTestId('catalogue-import-error')).toHaveTextContent('pinned');
    expect(importMutate).not.toHaveBeenCalled();
  });

  it('imports a git source that carries a full commit SHA', async () => {
    const user = userEvent.setup();
    const commit = 'a'.repeat(40);
    renderPage();
    await user.selectOptions(screen.getByTestId('catalogue-import-kind'), 'git');
    await user.type(
      screen.getByTestId('catalogue-import-ref'),
      'https://example.com/acme/agents.git',
    );
    await user.type(screen.getByTestId('catalogue-import-commit'), commit);
    await user.click(screen.getByTestId('catalogue-import-submit'));
    await waitFor(() =>
      expect(importMutate).toHaveBeenCalledWith({
        source: { kind: 'git', ref: 'https://example.com/acme/agents.git', commit },
      }),
    );
  });

  it('opens the trust dialog for the exact version and sends the approval id', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByTestId('catalogue-trust-core/reviewer'));
    const dialog = await screen.findByTestId('confirm-write-dialog');
    expect(within(dialog).getByText('agent.trust')).toBeInTheDocument();
    expect(dialog).toHaveTextContent('core/reviewer@1.2.0');
    await user.click(within(dialog).getByRole('button', { name: 'Confirm' }));
    await waitFor(() =>
      expect(trustMutate).toHaveBeenCalledWith({
        key: 'core/reviewer',
        version: '1.2.0',
        approvalId: APPROVAL_ID,
      }),
    );
    expect(approvalMutate).toHaveBeenCalledWith({
      action: 'agent.trust',
      payload: { key: 'core/reviewer', version: '1.2.0' },
    });
  });

  it('activates a verified package through a package.activate approval', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(screen.getByTestId('catalogue-activate-core/reviewer'));
    const dialog = await screen.findByTestId('confirm-write-dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Confirm' }));
    await waitFor(() =>
      expect(activateMutate).toHaveBeenCalledWith({
        key: 'core/reviewer',
        version: '1.2.0',
        approvalId: APPROVAL_ID,
      }),
    );
  });

  it('proposes to the catalogue only after a rationale is entered and approved', async () => {
    const user = userEvent.setup();
    renderPage();
    expect(screen.getByTestId('catalogue-propose-core/reviewer')).toBeDisabled();
    await user.type(screen.getByTestId('catalogue-propose-rationale'), 'Useful to the team');
    await user.click(screen.getByTestId('catalogue-propose-core/reviewer'));
    const dialog = await screen.findByTestId('confirm-write-dialog');
    expect(within(dialog).getByText('catalogue.propose')).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Confirm' }));
    await waitFor(() =>
      expect(proposeMutate).toHaveBeenCalledWith({
        key: 'core/reviewer',
        rationale: 'Useful to the team',
        approvalId: APPROVAL_ID,
      }),
    );
  });

  it('offers no personal-bag export mode', () => {
    renderPage();
    const select = screen.getByTestId('catalogue-export-core/reviewer');
    const values = within(select)
      .getAllByRole('option')
      .map((option) => (option as HTMLOptionElement).value);
    expect(values).toEqual(['skill', 'skill+team', 'skill+public']);
    expect(values.some((value) => value.includes('personal'))).toBe(false);
  });

  it('offers only the skill export when the storage scope is unknown', () => {
    mockPackages([card({ key: 'acme/unknown-scope', storageScope: undefined })]);
    renderPage();
    const select = screen.getByTestId('catalogue-export-acme/unknown-scope');
    expect(within(select).getAllByRole('option')).toHaveLength(1);
  });

  it('loads the next page of packages on request', async () => {
    const user = userEvent.setup();
    const fetchNextPage = vi.fn();
    hooks.usePackages.mockReturnValue({
      data: { pages: [{ items: [card()], nextCursor: 'next' }] },
      isLoading: false,
      isError: false,
      hasNextPage: true,
      isFetchingNextPage: false,
      fetchNextPage,
    });
    renderPage();
    await user.click(screen.getByTestId('catalogue-load-more'));
    expect(fetchNextPage).toHaveBeenCalled();
  });

  it('exports only the skill for a sidecar package and shows its badge', async () => {
    const user = userEvent.setup();
    mockPackages([card({ key: 'acme/sample-agent', storageScope: 'external_sidecar' })]);
    renderPage();
    expect(screen.getByTestId('catalogue-sidecar-acme/sample-agent')).toBeInTheDocument();
    const select = screen.getByTestId('catalogue-export-acme/sample-agent');
    expect(within(select).getAllByRole('option')).toHaveLength(1);
    await user.click(screen.getByTestId('catalogue-export-run-acme/sample-agent'));
    await waitFor(() =>
      expect(exportMutate).toHaveBeenCalledWith({ key: 'acme/sample-agent', mode: 'skill' }),
    );
  });
});
