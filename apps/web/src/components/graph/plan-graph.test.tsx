// SPDX-License-Identifier: Apache-2.0
import type { OrchestrationPlan } from '@ambrosio/schemas';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

import { PlanGraph } from './plan-graph.js';

const dossierHash = `sha256:${'a'.repeat(64)}`;
const policyBundleHash = `sha256:${'b'.repeat(64)}`;

const basePlan: OrchestrationPlan = {
  planId: 'pl_01',
  workItem: 'DEMO-0000',
  profile: 'demo-team',
  variant: 'standard',
  intake: {
    id: 'in_01',
    origin: 'imported',
    depth: 'baseline',
    dossierHash,
    openBlockingQuestions: 0,
    assumptions: [],
  },
  steps: [
    {
      id: 's1',
      role: 'researcher',
      blueprint: 'researcher@3',
      modelClass: 'fast-coder',
      repo: 'acme/monolith',
      mode: 'ask',
      dependsOn: [],
      budget: { minutes: 10 },
    },
    {
      id: 's2',
      role: 'implementer',
      blueprint: 'implementer@5',
      modelClass: 'deep-reasoner',
      repo: 'acme/monolith',
      mode: 'agent',
      dependsOn: [],
    },
    {
      id: 's3',
      role: 'reviewer',
      blueprint: 'reviewer@4',
      modelClass: 'reviewer',
      dependsOn: ['s2'],
      independentOf: ['s1'],
    },
  ],
  expectedPrs: [],
  prEdges: [],
  policyBundleHash,
  risks: [],
  questions: [],
  estimate: { minutes: 10, cursorUsage: 'low' },
};

describe('PlanGraph', () => {
  it('labels steps sharing a layer as parallel and does not draw independentOf edges', () => {
    render(<PlanGraph plan={basePlan} selectedStepId={null} onSelectStep={() => {}} />);

    expect(screen.getByTestId('plan-graph')).toBeInTheDocument();
    const s1 = screen.getByTestId('plan-graph-node-s1');
    const s2 = screen.getByTestId('plan-graph-node-s2');
    expect(s1.textContent).toContain('parallel');
    expect(s2.textContent).toContain('parallel');
    expect(s1).toHaveAccessibleName('s1 researcher, parallel');
    expect(screen.queryByText(/s3 depends on s1/i)).not.toBeInTheDocument();
    const edgePolylines = screen.getByTestId('plan-graph').querySelectorAll('.graph-edge');
    expect(edgePolylines).toHaveLength(1);
    expect(screen.getAllByText('parallel')).toHaveLength(2);

    const s1Description = document.getElementById('plan-graph-node-desc-s1');
    expect(s1Description?.textContent).toContain('model fast-coder');
    expect(s1Description?.textContent).toContain('repo acme/monolith');
    expect(s1Description?.textContent).toContain('mode ask');
    expect(s1Description?.textContent).toContain('budget 10 minutes');
  });

  it('renders plan-graph-error with cycle ids when steps contain a cycle', () => {
    const cyclicPlan: OrchestrationPlan = {
      ...basePlan,
      steps: [
        {
          id: 'a',
          role: 'implementer',
          blueprint: 'implementer@1',
          modelClass: 'fast-coder',
          dependsOn: ['b'],
        },
        {
          id: 'b',
          role: 'reviewer',
          blueprint: 'reviewer@1',
          modelClass: 'reviewer',
          dependsOn: ['a'],
        },
      ],
    };

    render(<PlanGraph plan={cyclicPlan} selectedStepId={null} onSelectStep={() => {}} />);

    const alert = screen.getByTestId('plan-graph-error');
    expect(alert).toHaveAttribute('role', 'alert');
    expect(alert.textContent).toMatch(/a/);
    expect(alert.textContent).toMatch(/b/);
  });

  it('renders plan-graph-empty when the plan has no steps', () => {
    render(
      <PlanGraph plan={{ ...basePlan, steps: [] }} selectedStepId={null} onSelectStep={() => {}} />,
    );

    expect(screen.getByTestId('plan-graph-empty')).toBeInTheDocument();
  });

  it('moves focus with arrow keys and Enter calls onSelectStep', async () => {
    const user = userEvent.setup();
    const onSelectStep = vi.fn();

    render(
      <PlanGraph
        plan={{
          ...basePlan,
          steps: [
            {
              id: 's1',
              role: 'researcher',
              blueprint: 'researcher@3',
              modelClass: 'fast-coder',
              dependsOn: [],
            },
            {
              id: 's2',
              role: 'implementer',
              blueprint: 'implementer@5',
              modelClass: 'deep-reasoner',
              dependsOn: ['s1'],
            },
          ],
        }}
        selectedStepId={null}
        onSelectStep={onSelectStep}
      />,
    );

    const s1 = screen.getByTestId('plan-graph-node-s1');
    s1.focus();
    expect(s1).toHaveFocus();

    await user.keyboard('{ArrowRight}');
    expect(screen.getByTestId('plan-graph-node-s2')).toHaveFocus();

    await user.keyboard('{Enter}');
    expect(onSelectStep).toHaveBeenCalledWith('s2');
  });

  it('Escape clears selection and keeps a tab stop when the focused step is removed', async () => {
    const user = userEvent.setup();
    const onSelectStep = vi.fn();
    const twoStepPlan: OrchestrationPlan = {
      ...basePlan,
      steps: [
        {
          id: 's1',
          role: 'researcher',
          blueprint: 'researcher@3',
          modelClass: 'fast-coder',
          dependsOn: [],
        },
        {
          id: 's2',
          role: 'implementer',
          blueprint: 'implementer@5',
          modelClass: 'deep-reasoner',
          dependsOn: ['s1'],
        },
      ],
    };

    const { rerender } = render(
      <PlanGraph plan={twoStepPlan} selectedStepId={null} onSelectStep={onSelectStep} />,
    );

    const s1 = screen.getByTestId('plan-graph-node-s1');
    await user.click(s1);
    onSelectStep.mockClear();
    expect(s1).toHaveAttribute('tabindex', '0');

    rerender(
      <PlanGraph
        plan={{
          ...twoStepPlan,
          steps: [
            {
              id: 's2',
              role: 'implementer',
              blueprint: 'implementer@5',
              modelClass: 'deep-reasoner',
              dependsOn: [],
            },
          ],
        }}
        selectedStepId="s2"
        onSelectStep={onSelectStep}
      />,
    );

    const tabStops = screen
      .getAllByRole('button')
      .filter((node) => node.getAttribute('tabindex') === '0');
    expect(tabStops).toHaveLength(1);
    expect(tabStops[0]).toHaveAttribute('data-testid', 'plan-graph-node-s2');

    screen.getByTestId('plan-graph-node-s2').focus();
    await user.keyboard('{Escape}');
    expect(onSelectStep).toHaveBeenCalledWith(null);
  });
});
