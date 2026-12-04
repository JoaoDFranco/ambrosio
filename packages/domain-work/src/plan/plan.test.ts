// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { computePlanHash, approvePlan, markPlanStale, rejectPlan, type Plan } from './plan';
import { validatePlan, type PlanValidationContext } from './validate';

const dossierHash = `sha256:${'a'.repeat(64)}`;
const policyHash = `sha256:${'b'.repeat(64)}`;

function basePlan(overrides?: Partial<Plan>): Plan {
  return {
    planId: 'pl_1',
    workItem: 'DEMO-1',
    profile: 'demo-apps',
    variant: 'standard',
    intake: {
      id: 'in_1',
      origin: 'imported',
      depth: 'deep',
      dossierHash,
      openBlockingQuestions: 0,
      assumptions: [],
    },
    steps: [
      {
        id: 's1',
        role: 'researcher',
        blueprint: 'researcher@1',
        modelClass: 'fast-coder',
        repo: 'acme/app',
        mode: 'ask',
        dependsOn: [],
        budget: { minutes: 10 },
      },
    ],
    expectedPrs: [],
    prEdges: [],
    policyBundleHash: policyHash,
    risks: [],
    questions: [],
    estimate: { minutes: 10, cursorUsage: 'low' },
    status: 'proposed',
    approvalId: null,
    previousPlanId: null,
    amendmentReason: null,
    amendmentDiff: null,
    ...overrides,
  };
}

function validContext(overrides?: Partial<PlanValidationContext>): PlanValidationContext {
  return {
    confirmedDossierHash: dossierHash,
    dossierConfirmed: true,
    isDossierStale: false,
    openBlockingQuestions: 0,
    agentRequests: [],
    installedAgents: [{ agentKey: 'researcher', status: 'trusted' }],
    namedTrialAgents: [],
    mandatoryGates: [],
    budgetLimitMinutes: 120,
    maxConcurrent: 2,
    prGraphEdges: [],
    ...overrides,
  };
}

describe('computePlanHash', () => {
  it('is stable across key order and changes when any step changes', () => {
    const plan = basePlan();
    const reordered: Plan = {
      amendmentDiff: plan.amendmentDiff,
      amendmentReason: plan.amendmentReason,
      previousPlanId: plan.previousPlanId,
      approvalId: plan.approvalId,
      status: plan.status,
      estimate: plan.estimate,
      questions: plan.questions,
      risks: plan.risks,
      policyBundleHash: plan.policyBundleHash,
      prEdges: plan.prEdges,
      expectedPrs: plan.expectedPrs,
      steps: plan.steps,
      intake: plan.intake,
      variant: plan.variant,
      profile: plan.profile,
      workItem: plan.workItem,
      planId: plan.planId,
    };
    expect(computePlanHash(reordered)).toBe(computePlanHash(plan));

    const changed = basePlan({
      steps: [
        {
          id: 's1',
          role: 'researcher',
          blueprint: 'researcher@1',
          modelClass: 'planner',
          repo: 'acme/app',
          mode: 'ask',
          dependsOn: [],
          budget: { minutes: 10 },
        },
      ],
    });
    expect(computePlanHash(changed)).not.toBe(computePlanHash(plan));
  });

  it('ignores status and approval id but includes amendment metadata in the hash', () => {
    const plan = basePlan();
    expect(computePlanHash(basePlan({ status: 'approved', approvalId: 'ap_x' }))).toBe(
      computePlanHash(plan),
    );
    expect(
      computePlanHash(
        basePlan({
          previousPlanId: 'pl_prev',
          amendmentReason: 'budget tweak',
          amendmentDiff: null,
        }),
      ),
    ).not.toBe(computePlanHash(plan));
  });
});

describe('approvePlan', () => {
  it('approves a valid plan with a matching receipt and stores the approval id', () => {
    const plan = basePlan();
    const report = validatePlan(plan, validContext());
    expect(report.isValid).toBe(true);
    const result = approvePlan(plan, { approvalId: 'ap_1', payloadHash: report.planHash }, report);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.status).toBe('approved');
      expect(result.value.approvalId).toBe('ap_1');
      expect(computePlanHash(result.value)).toBe(computePlanHash(plan));
    }
  });

  it('rejects a valid report whose plan hash belongs to a plan edited after validation', () => {
    const validated = basePlan();
    const report = validatePlan(validated, validContext());
    expect(report.isValid).toBe(true);
    const edited = basePlan({ estimate: { minutes: 20, cursorUsage: 'low' } });
    const result = approvePlan(
      edited,
      { approvalId: 'ap_1', payloadHash: computePlanHash(edited) },
      report,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('precondition_failed');
    }
  });

  it('changes the plan hash when a step of an approved plan is edited', () => {
    const plan = basePlan();
    const report = validatePlan(plan, validContext());
    const approved = approvePlan(
      plan,
      { approvalId: 'ap_1', payloadHash: report.planHash },
      report,
    );
    expect(approved.ok).toBe(true);
    if (approved.ok) {
      const [firstStep] = approved.value.steps;
      expect(firstStep).toBeDefined();
      if (firstStep !== undefined) {
        const edited: Plan = {
          ...approved.value,
          steps: [{ ...firstStep, budget: { minutes: 30 } }],
        };
        expect(computePlanHash(edited)).not.toBe(report.planHash);
      }
    }
  });

  it('rejects a receipt whose payload hash differs from the plan hash with approval_invalid', () => {
    const plan = basePlan();
    const report = validatePlan(plan, validContext());
    const result = approvePlan(
      plan,
      { approvalId: 'ap_1', payloadHash: `${dossierHash}-wrong` },
      report,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('approval_invalid');
    }
  });

  it('rejects a report containing dossier_stale', () => {
    const plan = basePlan();
    const report = validatePlan(plan, validContext({ isDossierStale: true }));
    expect(report.isValid).toBe(false);
    expect(report.violations.some((entry) => entry.code === 'dossier_stale')).toBe(true);
    const result = approvePlan(plan, { approvalId: 'ap_1', payloadHash: report.planHash }, report);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('precondition_failed');
    }
  });
});

describe('plan status transitions', () => {
  it('marks an approved plan stale and refuses to approve stale or rejected plans', () => {
    const proposed = basePlan();
    const approved = basePlan({
      status: 'approved',
      approvalId: 'ap_1',
    });
    const stale = markPlanStale(approved);
    expect(stale.ok).toBe(true);
    if (stale.ok) {
      expect(stale.value.status).toBe('stale');
    }

    const rejected = rejectPlan(proposed);
    expect(rejected.ok).toBe(true);
    if (rejected.ok) {
      const approveRejected = approvePlan(
        rejected.value,
        { approvalId: 'ap_2', payloadHash: computePlanHash(rejected.value) },
        validatePlan(rejected.value, validContext()),
      );
      expect(approveRejected.ok).toBe(false);
    }

    const stalePlan = basePlan({ status: 'stale' });
    const approveStale = approvePlan(
      stalePlan,
      { approvalId: 'ap_3', payloadHash: computePlanHash(stalePlan) },
      validatePlan(stalePlan, validContext()),
    );
    expect(approveStale.ok).toBe(false);
  });
});
