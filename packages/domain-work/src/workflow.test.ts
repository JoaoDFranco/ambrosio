// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import type { WorkflowDefinition } from '@ambrosio/schemas';

import { assertMandatoryGatesPreserved, classifyStepEffect, validateWorkflow } from './workflow';

function implementationShell(extraSteps: WorkflowDefinition['spec']['steps']): WorkflowDefinition {
  return {
    apiVersion: 'ambrosio/v1',
    kind: 'Workflow',
    metadata: { key: 'feature-task', version: '1.0.0' },
    spec: {
      steps: [
        { id: 'intake', kind: 'agent', uses: 'intake', mandatory: true },
        { id: 'confirm-spec', kind: 'gate', mandatory: true, approvalAction: 'intake.confirm' },
        { id: 'orchestrate', kind: 'agent', uses: 'orchestrate', mandatory: true },
        { id: 'approve-plan', kind: 'gate', mandatory: true, approvalAction: 'plan.approve' },
        ...extraSteps,
      ],
    },
  };
}

describe('validateWorkflow', () => {
  it('rejects duplicate ids, unknown kinds, dangling inputs and cycles', () => {
    const duplicate = validateWorkflow({
      apiVersion: 'ambrosio/v1',
      kind: 'Workflow',
      metadata: { key: 'custom', version: '1.0.0' },
      spec: {
        steps: [
          { id: 'a', kind: 'agent', blueprint: 'planner' },
          { id: 'a', kind: 'agent', blueprint: 'planner' },
        ],
      },
    });
    expect(duplicate.ok).toBe(false);
    if (!duplicate.ok) {
      expect(duplicate.error.code).toBe('validation_failed');
      expect(duplicate.error.message).toContain('a');
    }

    const unknownKind = validateWorkflow({
      apiVersion: 'ambrosio/v1',
      kind: 'Workflow',
      metadata: { key: 'custom', version: '1.0.0' },
      spec: { steps: [{ id: 'bad', kind: 'script' as 'agent', blueprint: 'x' }] },
    });
    expect(unknownKind.ok).toBe(false);
    if (!unknownKind.ok) {
      expect(unknownKind.error.code).toBe('validation_failed');
      expect(unknownKind.error.message).toContain('bad');
    }

    const dangling = validateWorkflow({
      apiVersion: 'ambrosio/v1',
      kind: 'Workflow',
      metadata: { key: 'custom', version: '1.0.0' },
      spec: {
        steps: [{ id: 'plan', kind: 'agent', blueprint: 'planner', inputs: ['missing.md'] }],
      },
    });
    expect(dangling.ok).toBe(false);
    if (!dangling.ok) {
      expect(dangling.error.code).toBe('validation_failed');
      expect(dangling.error.message).toContain('plan');
    }

    const cycle = validateWorkflow({
      apiVersion: 'ambrosio/v1',
      kind: 'Workflow',
      metadata: { key: 'custom', version: '1.0.0' },
      spec: {
        steps: [
          { id: 'a', kind: 'agent', blueprint: 'x', inputs: ['b.out'], outputs: ['a.out'] },
          { id: 'b', kind: 'agent', blueprint: 'x', inputs: ['a.out'], outputs: ['b.out'] },
        ],
      },
    });
    expect(cycle.ok).toBe(false);
    if (!cycle.ok) {
      expect(cycle.error.code).toBe('validation_failed');
      // Only cycle detection lists b: its own input is produced by an earlier step.
      expect(cycle.error.message).toContain('invalid workflow steps: a, b');
    }
  });

  it('rejects an implementation workflow that omits the mandatory prefix', () => {
    const missingPrefix = validateWorkflow({
      apiVersion: 'ambrosio/v1',
      kind: 'Workflow',
      metadata: { key: 'feature-task', version: '1.0.0' },
      spec: {
        steps: [{ id: 'implement', kind: 'agent', blueprint: 'implementer-backend' }],
      },
    });
    expect(missingPrefix.ok).toBe(false);
    if (!missingPrefix.ok) {
      expect(missingPrefix.error.code).toBe('validation_failed');
    }
  });

  it('requires the implementation prefix when selected for implementation on a custom key', () => {
    const custom = validateWorkflow(
      {
        apiVersion: 'ambrosio/v1',
        kind: 'Workflow',
        metadata: { key: 'custom-impl', version: '1.0.0' },
        spec: {
          steps: [{ id: 'implement', kind: 'agent', blueprint: 'implementer-backend' }],
        },
      },
      { selectedForImplementation: true },
    );
    expect(custom.ok).toBe(false);

    const wrongKinds = validateWorkflow({
      apiVersion: 'ambrosio/v1',
      kind: 'Workflow',
      metadata: { key: 'feature-task', version: '1.0.0' },
      spec: {
        steps: [
          { id: 'intake', kind: 'deterministic', action: 'intake.precompute' },
          { id: 'confirm-spec', kind: 'agent', blueprint: 'planner' },
          { id: 'orchestrate', kind: 'agent', uses: 'orchestrate' },
          { id: 'approve-plan', kind: 'gate', approvalAction: 'plan.approve' },
        ],
      },
    });
    expect(wrongKinds.ok).toBe(false);
  });
});

describe('assertMandatoryGatesPreserved', () => {
  it('returns invariant_violated when a mandatory gate is removed from an adapted workflow', () => {
    const template = implementationShell([
      { id: 'approve-pr', kind: 'gate', mandatory: true },
      { id: 'approve-learning', kind: 'gate', mandatory: true },
    ]);
    const adapted = implementationShell([]);
    const result = assertMandatoryGatesPreserved(template, adapted);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('invariant_violated');
    }
  });

  it('treats approve-pr without a mandatory flag as non-removable like the shipped template', () => {
    const template = implementationShell([
      { id: 'approve-pr', kind: 'gate', approvalAction: 'github.pr.create' },
    ]);
    const adapted = implementationShell([]);
    const result = assertMandatoryGatesPreserved(template, adapted);
    expect(result.ok).toBe(false);
  });

  it('rejects a mandatory gate retyped as a deterministic step while another gate of its kind remains', () => {
    const template = implementationShell([
      { id: 'approve-pr', kind: 'gate', approvalAction: 'github.pr.create' },
    ]);
    const adapted = implementationShell([
      { id: 'approve-pr', kind: 'deterministic', action: 'repo.test-and-lint' },
      { id: 'open-pr-gate', kind: 'gate', approvalAction: 'github.pr.create' },
    ]);
    const result = assertMandatoryGatesPreserved(template, adapted);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('invariant_violated');
      expect(result.error.message).toContain('approve-pr');
    }
  });

  it('rejects a mandatory gate whose approval action changes its gate kind', () => {
    const template = implementationShell([
      { id: 'approve-pr', kind: 'gate', approvalAction: 'github.pr.create' },
    ]);
    const adapted = implementationShell([
      { id: 'approve-pr', kind: 'gate', approvalAction: 'plan.approve' },
      { id: 'open-pr-gate', kind: 'gate', approvalAction: 'github.pr.create' },
    ]);
    const result = assertMandatoryGatesPreserved(template, adapted);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('invariant_violated');
    }
  });

  it('accepts an adapted workflow that keeps every mandatory step with its kind', () => {
    const template = implementationShell([
      { id: 'approve-pr', kind: 'gate', approvalAction: 'github.pr.create' },
    ]);
    const adapted = implementationShell([
      { id: 'implement', kind: 'agent', blueprint: 'implementer-backend' },
      { id: 'approve-pr', kind: 'gate', approvalAction: 'github.pr.create' },
    ]);
    expect(assertMandatoryGatesPreserved(template, adapted).ok).toBe(true);
  });
});

describe('classifyStepEffect', () => {
  it('treats an unknown deterministic action as a worktree write', () => {
    expect(
      classifyStepEffect({ kind: 'deterministic', action: 'repo.mystery-action', readOnly: false }),
    ).toBe('worktree');
  });

  it('classifies external actions as external even when readOnly is set on the step', () => {
    expect(
      classifyStepEffect({
        kind: 'deterministic',
        action: 'github.create-pr',
        readOnly: true,
      }),
    ).toBe('external');
  });

  it('lists reviewed read-only deterministic actions including infra dry-run', () => {
    expect(
      classifyStepEffect({ kind: 'deterministic', action: 'infra.dry-run', readOnly: false }),
    ).toBe('read_only');
  });
});
