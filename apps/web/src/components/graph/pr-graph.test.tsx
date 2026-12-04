// SPDX-License-Identifier: Apache-2.0
import type { PrSnapshot } from '@ambrosio/schemas';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

import { PrGraph, type PrGraphDependency, type PrGraphProps } from './pr-graph.js';

function snapshot(repo: string, number: number, overrides?: Partial<PrSnapshot>): PrSnapshot {
  return {
    pr: {
      repo,
      number,
      state: 'OPEN',
      draft: false,
      mergeable: 'MERGEABLE',
      mergeStateStatus: 'CLEAN',
      reviewDecision: 'REVIEW_REQUIRED',
      ci: { state: 'pending', failing: [] },
      unresolvedThreads: 0,
      ticketKeys: [],
      workItemExternalKey: null,
      title: 'Example change',
      createdAt: '2026-03-28T12:00:00.000Z',
      authoredByAgent: false,
    },
    dependencies: [],
    blockedBy: [],
    ...overrides,
  };
}

const prA = snapshot('acme/monolith', 1, {
  pr: {
    repo: 'acme/monolith',
    number: 1,
    state: 'OPEN',
    draft: false,
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    reviewDecision: 'APPROVED',
    ci: { state: 'passing', failing: [] },
    unresolvedThreads: 0,
    ticketKeys: [],
    workItemExternalKey: null,
    title: 'Example change',
    createdAt: '2026-03-28T12:00:00.000Z',
    authoredByAgent: false,
  },
});

const prB = snapshot('acme/monolith', 2, {
  pr: {
    repo: 'acme/monolith',
    number: 2,
    state: 'OPEN',
    draft: false,
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'BLOCKED',
    reviewDecision: 'CHANGES_REQUESTED',
    ci: { state: 'failing', failing: [{ name: 'ci', excerpt: 'failed' }] },
    unresolvedThreads: 1,
    ticketKeys: [],
    workItemExternalKey: null,
    title: 'Example change',
    createdAt: '2026-03-28T12:00:00.000Z',
    authoredByAgent: false,
  },
  blockedBy: ['acme/data-service#45 not deployed to prod'],
});

const baseDeps: readonly PrGraphDependency[] = [
  {
    from: 'acme/monolith#1',
    kind: 'stacked_on',
    to: 'acme/monolith#2',
    source: 'inferred',
    status: 'open',
  },
  {
    from: 'acme/monolith#2',
    kind: 'deploy_after',
    to: 'acme/data-service#45',
    environment: 'prod',
    source: 'body_marker',
    status: 'open',
  },
  {
    from: 'acme/monolith#2',
    kind: 'merge_after',
    to: 'acme/monolith#1',
    source: 'human',
    status: 'dismissed',
  },
];

function renderGraph(overrides?: Partial<PrGraphProps>): ReturnType<typeof render> {
  return render(
    <PrGraph
      prs={[prA, prB]}
      dependencies={baseDeps}
      selectedId={null}
      onSelect={() => {}}
      {...overrides}
    />,
  );
}

describe('PrGraph', () => {
  it('renders one node per PR with ci, review, and blocked reasons linked by aria-describedby', () => {
    renderGraph();

    const node = screen.getByTestId('pr-graph-node-acme/monolith#2');
    expect(node).toHaveAttribute('data-ci', 'failing');
    expect(node).toHaveAttribute('data-review', 'changes_requested');
    expect(node).toHaveAttribute('data-blocked', 'true');
    const blockedId = 'pr-graph-blocked-desc-acme-monolith#2';
    expect(node).toHaveAttribute('aria-describedby', blockedId);
    expect(node).toHaveAccessibleName(
      'acme/monolith#2, changes_requested review, CI failing, blocked',
    );

    const reasons = screen.getByTestId('pr-graph-blocked-acme/monolith#2');
    expect(reasons).toHaveTextContent('Blocked: acme/monolith#2');
    expect(reasons).toHaveTextContent('acme/data-service#45 not deployed to prod');
  });

  it('renders repository lane bands and labels', () => {
    renderGraph();

    const acmeLane = screen.getByTestId('pr-graph-lane-acme/monolith');
    const platformLane = screen.getByTestId('pr-graph-lane-acme/data-service');
    expect(acmeLane.querySelector('.graph-lane-label')).toHaveTextContent('acme/monolith');
    expect(platformLane.querySelector('.graph-lane-label')).toHaveTextContent('acme/data-service');
  });

  it('highlights the longest open dependency chain as the critical path', () => {
    renderGraph();

    expect(screen.getByTestId('pr-graph-node-acme/monolith#1')).toHaveAttribute(
      'data-critical-path',
      'true',
    );
    expect(screen.getByTestId('pr-graph-node-acme/monolith#2')).toHaveAttribute(
      'data-critical-path',
      'true',
    );
  });

  it('renders a gate node and lists nodes in the sr-only alternative', () => {
    render(
      <PrGraph
        prs={[prA]}
        dependencies={[
          {
            from: 'acme/monolith#1',
            kind: 'deploy_after',
            gate: 'migration-applied:prod',
            environment: 'prod',
            source: 'human',
            status: 'open',
          },
        ]}
        selectedId={null}
        onSelect={() => {}}
      />,
    );

    expect(screen.getByTestId('pr-graph-node-migration-applied:prod')).toBeInTheDocument();
    const alternative = document.querySelector('.sr-only');
    expect(alternative?.textContent).toContain('acme/monolith#1');
    expect(alternative?.textContent).toContain('migration-applied:prod');
  });

  it('renders pr-graph-error when dependencies contain a cycle', () => {
    render(
      <PrGraph
        prs={[
          snapshot('acme/monolith', 1),
          snapshot('acme/monolith', 2),
          snapshot('acme/monolith', 3),
        ]}
        dependencies={[
          {
            from: 'acme/monolith#1',
            kind: 'stacked_on',
            to: 'acme/monolith#2',
            source: 'human',
            status: 'open',
          },
          {
            from: 'acme/monolith#2',
            kind: 'stacked_on',
            to: 'acme/monolith#3',
            source: 'human',
            status: 'open',
          },
          {
            from: 'acme/monolith#3',
            kind: 'stacked_on',
            to: 'acme/monolith#1',
            source: 'human',
            status: 'open',
          },
        ]}
        selectedId={null}
        onSelect={() => {}}
      />,
    );

    const alert = screen.getByTestId('pr-graph-error');
    expect(alert).toHaveAttribute('role', 'alert');
    expect(alert.textContent).toMatch(/acme\/monolith#1/);
  });

  it('keeps exactly one graph node in the tab order', () => {
    renderGraph();

    const tabStops = screen
      .getAllByRole('button')
      .filter((node) => node.getAttribute('tabindex') === '0');
    expect(tabStops).toHaveLength(1);
  });

  it('draws distinct deploy_after and stacked_on edges, hides dismissed edges, and marks inferred edges', () => {
    renderGraph();

    expect(
      screen.getByTestId('pr-graph-edge-acme/monolith#1-acme/monolith#2-stacked_on'),
    ).toHaveAttribute('data-kind', 'stacked_on');
    expect(
      screen.getByTestId('pr-graph-edge-acme/monolith#2-acme/data-service#45-deploy_after'),
    ).toHaveAttribute('data-kind', 'deploy_after');
    expect(
      screen.queryByTestId('pr-graph-edge-acme/monolith#2-acme/monolith#1-merge_after'),
    ).not.toBeInTheDocument();

    const stacked = screen.getByTestId('pr-graph-edge-acme/monolith#1-acme/monolith#2-stacked_on');
    expect(stacked).toHaveAttribute('data-inferred', 'true');
    expect(screen.getByText(/stacked_on \(inferred\)/)).toBeInTheDocument();
    const alternative = document.querySelector('.sr-only');
    expect(alternative?.textContent).toContain('stacked_on acme/monolith#2 (inferred)');
  });

  it('moves focus with arrow keys, Enter calls onSelect, and Escape clears selection', async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();

    renderGraph({ onSelect });

    const first = screen.getByTestId('pr-graph-node-acme/monolith#1');
    first.focus();
    await user.keyboard('{ArrowRight}');
    expect(screen.getByTestId('pr-graph-node-acme/monolith#2')).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(onSelect).toHaveBeenCalledWith('acme/monolith#2');
    await user.keyboard('{Escape}');
    expect(onSelect).toHaveBeenCalledWith(null);
  });

  it('does not render merge or approve controls and shows empty state for empty input', () => {
    renderGraph();
    expect(screen.queryByRole('button', { name: /^merge$/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^approve$/i })).not.toBeInTheDocument();

    render(<PrGraph prs={[]} dependencies={[]} selectedId={null} onSelect={() => {}} />);
    expect(screen.getByTestId('pr-graph-empty')).toBeInTheDocument();
  });
});
