// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';

import { WorkflowDefinition, WorkflowStep } from './workflow';

const featureTaskWorkflow = {
  apiVersion: 'ambrosio/v1',
  kind: 'Workflow',
  metadata: { key: 'feature-task', version: '1.0.0' },
  spec: {
    steps: [
      { id: 'refresh-spec', kind: 'deterministic', action: 'ticket.sync-spec' },
      { id: 'research', kind: 'agent', blueprint: 'researcher', outputs: ['research.md'] },
      {
        id: 'plan',
        kind: 'agent',
        blueprint: 'planner',
        inputs: ['research.md'],
        outputs: ['plan.json', 'plan.md'],
      },
      { id: 'approve-plan', kind: 'gate' },
      {
        id: 'implement',
        kind: 'agent',
        blueprint: 'implementer-{stack}',
        foreach: 'plan.prStack',
      },
      { id: 'verify', kind: 'deterministic', action: 'repo.test-and-lint' },
      { id: 'preflight-review', kind: 'agent', blueprint: 'review-panel', mode: 'self-review' },
      { id: 'approve-pr', kind: 'gate' },
      { id: 'open-pr', kind: 'deterministic', action: 'github.create-pr' },
      { id: 'await-merge', kind: 'wait', until: 'pr.merged-or-closed' },
      { id: 'retrospective', kind: 'agent', blueprint: 'retrospective' },
      { id: 'approve-learning', kind: 'gate' },
    ],
  },
};

describe('workflow', () => {
  it('validates the feature-task workflow', () => {
    expect(Value.Check(WorkflowDefinition, featureTaskWorkflow)).toBe(true);
  });

  it('rejects unknown step kinds and agent steps with both blueprint and uses', () => {
    expect(
      Value.Check(WorkflowDefinition, {
        ...featureTaskWorkflow,
        spec: { steps: [{ id: 'bad', kind: 'script', action: 'noop' }] },
      }),
    ).toBe(false);

    expect(
      Value.Check(WorkflowStep, {
        id: 'x',
        kind: 'agent',
        blueprint: 'planner',
        uses: 'legacy-planner',
      }),
    ).toBe(false);
  });

  it('accepts template steps with mandatory, readOnly, approvalAction, and uses-only agent steps', () => {
    expect(
      Value.Check(WorkflowStep, {
        id: 'gate-plan',
        kind: 'gate',
        mandatory: true,
        readOnly: true,
        approvalAction: 'plan.approve',
      }),
    ).toBe(true);
    expect(
      Value.Check(WorkflowStep, {
        id: 'research',
        kind: 'agent',
        uses: 'researcher',
        roundCap: 2,
        mandatory: false,
      }),
    ).toBe(true);
  });
});
