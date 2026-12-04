// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { computePlanHash, type Plan } from './plan';
import { createAmendment, diffPlans } from './diff';

const dossierHash = `sha256:${'f'.repeat(64)}`;
const policyHash = `sha256:${'0'.repeat(64)}`;

function basePlan(planId: string, stepMinutes: number): Plan {
  return {
    planId,
    workItem: 'DEMO-3',
    profile: 'demo-apps',
    variant: 'standard',
    intake: {
      id: 'in_3',
      origin: 'imported',
      depth: 'baseline',
      dossierHash,
      openBlockingQuestions: 0,
      assumptions: [],
    },
    steps: [
      {
        id: 's1',
        role: 'implementer',
        blueprint: 'implementer@1',
        modelClass: 'deep-reasoner',
        repo: 'acme/app',
        mode: 'agent',
        dependsOn: [],
        budget: { minutes: stepMinutes },
      },
    ],
    expectedPrs: [],
    prEdges: [],
    policyBundleHash: policyHash,
    risks: [],
    questions: [],
    estimate: { minutes: stepMinutes, cursorUsage: 'low' },
    status: 'approved',
    approvalId: 'ap_old',
    previousPlanId: null,
    amendmentReason: null,
    amendmentDiff: null,
  };
}

describe('diffPlans', () => {
  it('lists added, removed and changed steps with fields in step-id order', () => {
    const previous = basePlan('pl_old', 10);
    const next: Plan = {
      ...basePlan('pl_new', 10),
      status: 'proposed',
      approvalId: null,
      steps: [
        {
          id: 's2',
          role: 'reviewer',
          blueprint: 'reviewer@1',
          modelClass: 'reviewer',
          mode: 'ask',
          dependsOn: ['s1'],
          budget: { minutes: 5 },
        },
        {
          id: 's1',
          role: 'implementer',
          blueprint: 'implementer@2',
          modelClass: 'deep-reasoner',
          repo: 'acme/app',
          mode: 'plan',
          dependsOn: [],
          budget: { minutes: 15 },
        },
      ],
    };

    const diff = diffPlans(previous, next);
    expect(diff.removedSteps).toEqual([]);
    expect(diff.addedSteps).toEqual(['s2']);
    expect(diff.changedSteps.map((entry) => entry.stepId)).toEqual(['s1']);
    expect([...(diff.changedSteps[0]?.fields ?? [])].sort()).toEqual(
      ['blueprint', 'budget', 'mode'].sort((a, b) => a.localeCompare(b)),
    );
  });

  it('marks identical plans as unchanged', () => {
    const plan = basePlan('pl_same', 12);
    const diff = diffPlans(plan, basePlan('pl_same', 12));
    expect(diff.isUnchanged).toBe(true);
  });

  it('marks a plan unchanged when only approval metadata on the record differs', () => {
    const previous = basePlan('pl_same', 12);
    const next: Plan = {
      ...basePlan('pl_same', 12),
      status: 'proposed',
      approvalId: null,
    };
    const diff = diffPlans(previous, next);
    expect(diff.isUnchanged).toBe(true);
  });

  it('detects content-only changes that do not alter steps', () => {
    const previous = basePlan('pl_same', 12);
    const next: Plan = {
      ...basePlan('pl_same', 12),
      policyBundleHash: `sha256:${'1'.repeat(64)}`,
    };
    const diff = diffPlans(previous, next);
    expect(diff.isUnchanged).toBe(false);
  });
});

describe('createAmendment', () => {
  it('returns a proposed plan with a new hash until separately approved', () => {
    const approved = basePlan('pl_a', 10);
    const next = basePlan('pl_a', 25);

    const amendment = createAmendment(approved, next, 'scope grew');
    expect(amendment.status).toBe('proposed');
    expect(amendment.previousPlanId).toBe('pl_a');
    expect(amendment.amendmentReason).toBe('scope grew');
    expect(amendment.amendmentDiff?.changedSteps[0]?.fields).toContain('budget');
    expect(computePlanHash(amendment)).not.toBe(computePlanHash(approved));
    expect(amendment.approvalId).toBeNull();
  });
});
