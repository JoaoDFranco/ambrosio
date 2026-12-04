// SPDX-License-Identifier: Apache-2.0
// Illustrative modelClass mapping: fast → fast-coder, strong → deep-reasoner, strong-alt → reviewer.

import { describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';

import { OrchestrationPlan, PlanStep } from './orchestration-plan';

const dossierHash = `sha256:${'e'.repeat(64)}`;
const policyBundleHash = `sha256:${'f'.repeat(64)}`;

const examplePlan = {
  planId: 'pl_01',
  workItem: 'DEMO-0000',
  profile: 'demo-team',
  variant: 'standard',
  intake: {
    id: 'in_01',
    origin: 'imported',
    depth: 'deep',
    dossierHash,
    openBlockingQuestions: 0,
    assumptions: ['a1'],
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
      dependsOn: ['s1'],
      opensPr: 'p1',
    },
    {
      id: 's3',
      role: 'reviewer',
      blueprint: 'reviewer@4',
      modelClass: 'reviewer',
      dependsOn: ['s2'],
      independentOf: ['s2'],
    },
  ],
  expectedPrs: [{ key: 'p1', repo: 'acme/monolith', title: 'Example change' }],
  prEdges: [],
  featureFlagPlan: {
    flagName: 'ExampleFlag',
    type: 'ProjectFeature',
    default: 'off',
    cleanupTicket: 'to create',
  },
  policyBundleHash,
  risks: ['risk'],
  questions: ['question'],
  estimate: { minutes: 45, cursorUsage: 'medium' },
};

describe('orchestration-plan', () => {
  it('accepts the example plan with dossierHash and rejects missing dossierHash', () => {
    expect(Value.Check(OrchestrationPlan, examplePlan)).toBe(true);
    expect(
      Value.Check(OrchestrationPlan, {
        ...examplePlan,
        intake: { ...examplePlan.intake, dossierHash: undefined },
      }),
    ).toBe(false);
  });

  it('accepts optional agent-discovery fields', () => {
    expect(
      Value.Check(OrchestrationPlan, {
        ...examplePlan,
        consideredAgents: [{ agent: 'frontend-implementer', used: false, reason: 'No UI change' }],
        waivers: [{ agent: 'scala-qa-engineer', reason: 'Tool not allowlisted' }],
      }),
    ).toBe(true);
  });

  it('validates PlanStep modes and blueprint refs', () => {
    expect(Value.Check(PlanStep, examplePlan.steps[0])).toBe(true);
    expect(Value.Check(PlanStep, { ...examplePlan.steps[0], mode: 'invalid' })).toBe(false);
  });

  it('accepts a known harness on a plan step and rejects an unknown one', () => {
    expect(Value.Check(PlanStep, { ...examplePlan.steps[0], harness: 'codex' })).toBe(true);
    expect(Value.Check(PlanStep, { ...examplePlan.steps[0], harness: 'emacs' })).toBe(false);
  });
});
