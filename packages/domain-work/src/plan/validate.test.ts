// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import type { Plan } from './plan';
import { validatePlan, type PlanValidationContext } from './validate';

const dossierHash = `sha256:${'c'.repeat(64)}`;
const otherDossierHash = `sha256:${'d'.repeat(64)}`;
const policyHash = `sha256:${'e'.repeat(64)}`;

function basePlan(overrides?: Partial<Plan>): Plan {
  return {
    planId: 'pl_2',
    workItem: 'DEMO-2',
    profile: 'demo-apps',
    variant: 'standard',
    intake: {
      id: 'in_2',
      origin: 'imported',
      depth: 'standard',
      dossierHash,
      openBlockingQuestions: 0,
      assumptions: [],
    },
    steps: [
      {
        id: 'implement',
        role: 'implementer',
        blueprint: 'implementer@2',
        modelClass: 'deep-reasoner',
        repo: 'acme/app',
        mode: 'agent',
        dependsOn: [],
        budget: { minutes: 20 },
      },
    ],
    expectedPrs: [],
    prEdges: [],
    policyBundleHash: policyHash,
    risks: [],
    questions: [],
    estimate: { minutes: 20, cursorUsage: 'medium' },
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
    installedAgents: [
      { agentKey: 'implementer', status: 'trusted' },
      { agentKey: 'reviewer', status: 'trusted' },
      { agentKey: 'trial-agent', status: 'trial' },
    ],
    namedTrialAgents: [],
    mandatoryGates: [],
    budgetLimitMinutes: 120,
    maxConcurrent: 2,
    prGraphEdges: [],
    ...overrides,
  };
}

describe('dossier binding', () => {
  it('rejects a plan whose dossier hash differs from the confirmed dossier', () => {
    const report = validatePlan(
      basePlan({ intake: { ...basePlan().intake, dossierHash: otherDossierHash } }),
      validContext(),
    );
    expect(report.isValid).toBe(false);
    expect(report.violations.some((entry) => entry.code === 'dossier_hash_mismatch')).toBe(true);
  });

  it('rejects a plan while a blocking question is open or the dossier is stale', () => {
    const blocking = validatePlan(
      basePlan({ intake: { ...basePlan().intake, openBlockingQuestions: 1 } }),
      validContext(),
    );
    expect(blocking.violations.some((entry) => entry.code === 'blocking_question_open')).toBe(true);

    const ctxBlocking = validatePlan(basePlan(), validContext({ openBlockingQuestions: 2 }));
    expect(ctxBlocking.violations.some((entry) => entry.code === 'blocking_question_open')).toBe(
      true,
    );

    const stale = validatePlan(basePlan(), validContext({ isDossierStale: true }));
    expect(stale.violations.some((entry) => entry.code === 'dossier_stale')).toBe(true);

    const unconfirmed = validatePlan(basePlan(), validContext({ dossierConfirmed: false }));
    expect(unconfirmed.violations.some((entry) => entry.code === 'dossier_not_confirmed')).toBe(
      true,
    );
  });
});

describe('agent requests', () => {
  it('rejects required agents without a waiver and rejects excluded agents', () => {
    const missing = validatePlan(
      basePlan(),
      validContext({
        agentRequests: [{ agentKey: 'scala-qa-engineer', mode: 'require' }],
      }),
    );
    expect(missing.violations.some((entry) => entry.code === 'required_agent_missing')).toBe(true);

    const waived = validatePlan(
      basePlan({ waivers: [{ agent: 'scala-qa-engineer', reason: 'not needed on this ticket' }] }),
      validContext({
        agentRequests: [{ agentKey: 'scala-qa-engineer', mode: 'require' }],
      }),
    );
    expect(waived.isValid).toBe(true);

    const excluded = validatePlan(
      basePlan({
        steps: [
          {
            id: 'review',
            role: 'reviewer',
            blueprint: 'reviewer@1',
            modelClass: 'reviewer',
            mode: 'ask',
            dependsOn: [],
            budget: { minutes: 5 },
          },
        ],
      }),
      validContext({
        installedAgents: [
          { agentKey: 'implementer', status: 'trusted' },
          { agentKey: 'reviewer', status: 'trusted' },
        ],
        agentRequests: [{ agentKey: 'reviewer', mode: 'exclude' }],
      }),
    );
    expect(excluded.violations.some((entry) => entry.code === 'excluded_agent_present')).toBe(true);
  });
});

describe('graph, roster and budget checks', () => {
  it('reports unknown blueprints, unnamed trial agents, cycles, removed gates and invalid model classes', () => {
    const unknown = validatePlan(
      basePlan({
        steps: [
          {
            id: 'ghost',
            role: 'implementer',
            blueprint: 'missing@1',
            modelClass: 'fast-coder',
            mode: 'agent',
            dependsOn: [],
            budget: { minutes: 5 },
          },
        ],
      }),
      validContext(),
    );
    expect(unknown.violations.some((entry) => entry.code === 'unknown_agent')).toBe(true);

    const trial = validatePlan(
      basePlan({
        steps: [
          {
            id: 'trial',
            role: 'implementer',
            blueprint: 'trial-agent@1',
            modelClass: 'fast-coder',
            mode: 'agent',
            dependsOn: [],
            budget: { minutes: 5 },
          },
        ],
      }),
      validContext(),
    );
    expect(trial.violations.some((entry) => entry.code === 'trial_agent_not_named')).toBe(true);

    const shadowOk = validatePlan(
      basePlan({
        steps: [
          {
            id: 'trusted',
            role: 'implementer',
            blueprint: 'implementer@2',
            modelClass: 'deep-reasoner',
            mode: 'agent',
            dependsOn: [],
            budget: { minutes: 10 },
          },
          {
            id: 'shadow',
            role: 'implementer',
            blueprint: 'trial-agent@1',
            modelClass: 'fast-coder',
            mode: 'agent',
            dependsOn: [],
            budget: { minutes: 5 },
          },
        ],
      }),
      validContext({
        shadowTrials: [
          {
            trialAgentKey: 'trial-agent',
            trustedAgentKey: 'implementer',
            role: 'implementer',
          },
        ],
      }),
    );
    expect(shadowOk.isValid).toBe(true);

    const cycle = validatePlan(
      basePlan({
        steps: [
          {
            id: 'a',
            role: 'implementer',
            blueprint: 'implementer@2',
            modelClass: 'deep-reasoner',
            mode: 'agent',
            dependsOn: ['b'],
            budget: { minutes: 5 },
          },
          {
            id: 'b',
            role: 'implementer',
            blueprint: 'implementer@2',
            modelClass: 'deep-reasoner',
            mode: 'agent',
            dependsOn: ['a'],
            budget: { minutes: 5 },
          },
        ],
      }),
      validContext(),
    );
    expect(cycle.violations.some((entry) => entry.code === 'cycle')).toBe(true);

    const gateRemoved = validatePlan(
      basePlan(),
      validContext({ mandatoryGates: ['approve-plan'] }),
    );
    expect(gateRemoved.violations.some((entry) => entry.code === 'gate_removed')).toBe(true);

    const badModel = validatePlan(
      basePlan({
        steps: [
          {
            id: 'bad',
            role: 'implementer',
            blueprint: 'implementer@2',
            modelClass: 'strong' as 'deep-reasoner',
            mode: 'agent',
            dependsOn: [],
            budget: { minutes: 5 },
          },
        ],
      }),
      validContext(),
    );
    expect(badModel.violations.some((entry) => entry.code === 'invalid_model_class')).toBe(true);

    const overBudget = validatePlan(
      basePlan({
        steps: [
          {
            id: 'long',
            role: 'implementer',
            blueprint: 'implementer@2',
            modelClass: 'deep-reasoner',
            mode: 'agent',
            dependsOn: [],
            budget: { minutes: 200 },
          },
        ],
      }),
      validContext({ budgetLimitMinutes: 30 }),
    );
    expect(overBudget.violations.some((entry) => entry.code === 'over_budget')).toBe(true);
  });

  it('accepts a step with no mode when other fields are valid', () => {
    const report = validatePlan(
      basePlan({
        steps: [
          {
            id: 'review',
            role: 'reviewer',
            blueprint: 'reviewer@1',
            modelClass: 'reviewer',
            dependsOn: [],
            budget: { minutes: 5 },
          },
        ],
      }),
      validContext({
        installedAgents: [
          { agentKey: 'implementer', status: 'trusted' },
          { agentKey: 'reviewer', status: 'trusted' },
        ],
      }),
    );
    expect(report.isValid).toBe(true);
  });

  it('reports invalid step mode under invalid_step_mode', () => {
    const report = validatePlan(
      basePlan({
        steps: [
          {
            id: 'bad-mode',
            role: 'implementer',
            blueprint: 'implementer@2',
            modelClass: 'deep-reasoner',
            mode: 'autopilot' as 'agent',
            dependsOn: [],
            budget: { minutes: 5 },
          },
        ],
      }),
      validContext(),
    );
    expect(report.violations.some((entry) => entry.code === 'invalid_step_mode')).toBe(true);
  });

  it('reports unknown dependencies, duplicate step ids and disabled agents as unknown', () => {
    const unknownDep = validatePlan(
      basePlan({
        steps: [
          {
            id: 'solo',
            role: 'implementer',
            blueprint: 'implementer@2',
            modelClass: 'deep-reasoner',
            mode: 'agent',
            dependsOn: ['missing'],
            budget: { minutes: 5 },
          },
        ],
      }),
      validContext(),
    );
    expect(unknownDep.violations.some((entry) => entry.code === 'unknown_dependency')).toBe(true);

    const duplicate = validatePlan(
      basePlan({
        steps: [
          {
            id: 'dup',
            role: 'implementer',
            blueprint: 'implementer@2',
            modelClass: 'deep-reasoner',
            mode: 'agent',
            dependsOn: [],
            budget: { minutes: 5 },
          },
          {
            id: 'dup',
            role: 'reviewer',
            blueprint: 'reviewer@1',
            modelClass: 'reviewer',
            mode: 'ask',
            dependsOn: [],
            budget: { minutes: 3 },
          },
        ],
      }),
      validContext({
        installedAgents: [
          { agentKey: 'implementer', status: 'trusted' },
          { agentKey: 'reviewer', status: 'trusted' },
        ],
      }),
    );
    expect(duplicate.violations.some((entry) => entry.code === 'duplicate_step_id')).toBe(true);

    const disabled = validatePlan(
      basePlan({
        steps: [
          {
            id: 'off',
            role: 'implementer',
            blueprint: 'implementer@2',
            modelClass: 'deep-reasoner',
            mode: 'agent',
            dependsOn: [],
            budget: { minutes: 5 },
          },
        ],
      }),
      validContext({
        installedAgents: [{ agentKey: 'implementer', status: 'disabled' }],
      }),
    );
    expect(disabled.violations.some((entry) => entry.code === 'unknown_agent')).toBe(true);
  });

  it('reports concurrency limits and pull request edge conflicts', () => {
    const parallel = validatePlan(
      basePlan({
        steps: [
          {
            id: 'p1',
            role: 'implementer',
            blueprint: 'implementer@2',
            modelClass: 'deep-reasoner',
            mode: 'agent',
            dependsOn: [],
            budget: { minutes: 5 },
          },
          {
            id: 'p2',
            role: 'reviewer',
            blueprint: 'reviewer@1',
            modelClass: 'reviewer',
            mode: 'ask',
            dependsOn: [],
            budget: { minutes: 5 },
          },
          {
            id: 'p3',
            role: 'implementer',
            blueprint: 'implementer@2',
            modelClass: 'fast-coder',
            mode: 'agent',
            dependsOn: [],
            budget: { minutes: 5 },
          },
        ],
      }),
      validContext({
        installedAgents: [
          { agentKey: 'implementer', status: 'trusted' },
          { agentKey: 'reviewer', status: 'trusted' },
        ],
        maxConcurrent: 2,
      }),
    );
    expect(parallel.violations.some((entry) => entry.code === 'concurrency_exceeded')).toBe(true);

    const reverseEdge = validatePlan(
      basePlan({
        prEdges: [{ from: 'pr_b', to: 'pr_a', kind: 'stacked_on' }],
      }),
      validContext({
        prGraphEdges: [{ from: 'pr_a', to: 'pr_b', kind: 'stacked_on' }],
      }),
    );
    expect(reverseEdge.violations.some((entry) => entry.code === 'pr_edge_conflict')).toBe(true);

    const reverseOtherKind = validatePlan(
      basePlan({
        prEdges: [{ from: 'pr_b', to: 'pr_a', kind: 'merge_after' }],
      }),
      validContext({
        prGraphEdges: [{ from: 'pr_a', to: 'pr_b', kind: 'stacked_on' }],
      }),
    );
    const otherKindConflicts = reverseOtherKind.violations.filter(
      (entry) => entry.code === 'pr_edge_conflict',
    );
    expect(otherKindConflicts.map((entry) => entry.message)).toEqual([
      'plan pull request edges would create a cycle in the existing graph',
    ]);

    const prCycle = validatePlan(
      basePlan({
        prEdges: [{ from: 'pr_c', to: 'pr_a', kind: 'stacked_on' }],
      }),
      validContext({
        prGraphEdges: [
          { from: 'pr_a', to: 'pr_b', kind: 'stacked_on' },
          { from: 'pr_b', to: 'pr_c', kind: 'stacked_on' },
        ],
      }),
    );
    expect(prCycle.violations.some((entry) => entry.code === 'pr_edge_conflict')).toBe(true);
  });

  it('rejects shadow trials when the trusted peer is missing or not trusted', () => {
    const steps = [
      {
        id: 'trusted',
        role: 'implementer',
        blueprint: 'implementer@2',
        modelClass: 'deep-reasoner' as const,
        mode: 'agent' as const,
        dependsOn: [] as string[],
        budget: { minutes: 10 },
      },
      {
        id: 'shadow',
        role: 'implementer',
        blueprint: 'trial-agent@1',
        modelClass: 'fast-coder' as const,
        mode: 'agent' as const,
        dependsOn: [] as string[],
        budget: { minutes: 5 },
      },
    ];
    const binding = {
      trialAgentKey: 'trial-agent',
      trustedAgentKey: 'implementer',
      role: 'implementer',
    };

    const untrustedPeer = validatePlan(
      basePlan({ steps }),
      validContext({
        installedAgents: [
          { agentKey: 'implementer', status: 'trial' },
          { agentKey: 'trial-agent', status: 'trial' },
        ],
        shadowTrials: [binding],
      }),
    );
    expect(untrustedPeer.violations.some((entry) => entry.code === 'trial_agent_not_named')).toBe(
      true,
    );

    const shadowStep = steps[1];
    if (shadowStep === undefined) {
      throw new Error('expected shadow trial step');
    }
    const noTrustedInstall = validatePlan(
      basePlan({
        steps: [shadowStep],
      }),
      validContext({
        installedAgents: [{ agentKey: 'trial-agent', status: 'trial' }],
        shadowTrials: [binding],
      }),
    );
    expect(
      noTrustedInstall.violations.some((entry) => entry.code === 'trial_agent_not_named'),
    ).toBe(true);
  });

  it('sorts violations by rule then step id then message', () => {
    const report = validatePlan(
      basePlan({
        steps: [
          {
            id: 'z_step',
            role: 'implementer',
            blueprint: 'missing-z@1',
            modelClass: 'deep-reasoner',
            mode: 'agent',
            dependsOn: ['ghost'],
            budget: { minutes: 5 },
          },
          {
            id: 'a_step',
            role: 'implementer',
            blueprint: 'missing-a@1',
            modelClass: 'deep-reasoner',
            mode: 'agent',
            dependsOn: [],
            budget: { minutes: 5 },
          },
        ],
      }),
      validContext(),
    );
    const ordered = report.violations.map((entry) => `${entry.rule}:${entry.stepId ?? ''}`);
    expect(ordered).toEqual(
      [...ordered].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0)),
    );
    for (let index = 1; index < report.violations.length; index += 1) {
      const previous = report.violations[index - 1];
      const current = report.violations[index];
      if (previous === undefined || current === undefined) {
        continue;
      }
      const ruleCmp = previous.rule < current.rule ? -1 : previous.rule > current.rule ? 1 : 0;
      if (ruleCmp > 0) {
        throw new Error('violations out of rule order');
      }
      if (ruleCmp === 0) {
        const prevStep = previous.stepId ?? '';
        const curStep = current.stepId ?? '';
        const stepCmp = prevStep < curStep ? -1 : prevStep > curStep ? 1 : 0;
        expect(stepCmp).toBeLessThanOrEqual(0);
      }
    }
  });
});
