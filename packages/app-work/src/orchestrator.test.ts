// SPDX-License-Identifier: Apache-2.0
import type { PlanViolation } from '@ambrosio/domain-work';
import { hashPayload, ok } from '@ambrosio/kernel';
import { PACKAGE_CATEGORIES } from '@ambrosio/schemas';
import { describe, expect, it } from 'vitest';

import type { StoredPlan } from './ports/orchestrator';
import {
  DEFAULT_TEMPLATE,
  buildIntakeHarness,
  type IntakeHarness,
  type IntakeHarnessOptions,
} from './testing/intake-fakes';

async function confirmedItem(h: IntakeHarness, key = 'ABC-1'): Promise<string> {
  const item = await h.seedItem({ key });
  const started = await h.intakeService.start(h.ctx, item.id, {});
  if (!started.ok || started.value.dossier === null) {
    throw new Error('intake did not start');
  }
  const token = h.approvals.issue('intake.confirm', {
    specHash: hashPayload(started.value.dossier.spec),
    dossierHash: started.value.dossier.hash,
  });
  const confirmed = await h.intakeService.confirm(h.ctx, started.value.run.id, {
    approvalId: token,
  });
  if (!confirmed.ok) {
    throw new Error(confirmed.error.message);
  }
  return item.id;
}

async function proposed(
  h: IntakeHarness,
  itemId: string,
  variant?: 'cheaper' | 'thorough',
): Promise<StoredPlan> {
  const result = await h.orchestrator.propose(
    h.ctx,
    itemId,
    variant === undefined ? {} : { variant },
  );
  if (!result.ok) {
    throw new Error(`${result.error.code}: ${result.error.message}`);
  }
  return result.value;
}

function planToken(h: IntakeHarness, plan: StoredPlan): string {
  return h.approvals.issue('plan.approve', { planHash: plan.planHash });
}

function violationsOf(result: {
  ok: boolean;
  error?: { details?: Readonly<Record<string, unknown>> };
}): readonly PlanViolation[] {
  const details = result.error?.details?.['violations'];
  return Array.isArray(details) ? (details as PlanViolation[]) : [];
}

function eventTypes(h: IntakeHarness): readonly string[] {
  return h.events.events.map((event) => event.type);
}

async function setup(
  options: IntakeHarnessOptions = {},
): Promise<{ h: IntakeHarness; itemId: string }> {
  const h = buildIntakeHarness(options);
  const itemId = await confirmedItem(h);
  return { h, itemId };
}

describe('OrchestratorService.propose', () => {
  it('stores a proposed plan bound to the confirmed dossier hash', async () => {
    const { h, itemId } = await setup();
    const plan = await proposed(h, itemId);
    const run = await h.uow.read((tx) => h.intake.latestForWorkItem(tx, itemId));

    expect(plan.status).toBe('proposed');
    expect(plan.intake.dossierHash).toBe(run.ok ? run.value?.dossierHash : null);
    expect(plan.planHash).toMatch(/^sha256:/);
    expect(eventTypes(h)).toContain('plan.proposed');
    expect(h.turns.calls.find((call) => call.prompt.role === 'orchestrator')?.mode).toBe('plan');
  });

  it('rejects a proposal while intake is not confirmed', async () => {
    const h = buildIntakeHarness();
    const item = await h.seedItem();
    await h.intakeService.start(h.ctx, item.id, {});
    const result = await h.orchestrator.propose(h.ctx, item.id, {});

    expect(!result.ok && result.error.code).toBe('precondition_failed');
  });

  it('rejects a proposal when the intake dossier has gone stale', async () => {
    const { h, itemId } = await setup();
    const run = await h.uow.read((tx) => h.intake.latestForWorkItem(tx, itemId));
    h.tickets.seedIssue('ABC-1', {
      title: 'Add the thing',
      snapshot: { providerFields: { summary: 'edited' } },
    });
    await h.intakeService.checkStaleness(h.ctx, run.ok && run.value !== null ? run.value.id : '', {
      trigger: 'step_boundary',
    });
    const result = await h.orchestrator.propose(h.ctx, itemId, {});

    expect(!result.ok && result.error.code).toBe('stale');
  });

  it('returns schema_mismatch and stores nothing when the agent output is invalid', async () => {
    const { h, itemId } = await setup();
    h.turns.respond('orchestrator', () => ok({ output: { steps: [] }, toolCalls: [], minutes: 1 }));
    const result = await h.orchestrator.propose(h.ctx, itemId, {});

    expect(!result.ok && result.error.code).toBe('schema_mismatch');
    expect(h.plans.all()).toHaveLength(0);
  });

  it('fails validation when a required agent is missing without a waiver', async () => {
    const { h, itemId } = await setup();
    await h.orchestrator.recordAgentRequest(h.ctx, itemId, {
      agentKey: 'verifier',
      mode: 'require',
    });
    h.roster.installed = [...h.roster.installed, { agentKey: 'verifier', status: 'trusted' }];
    const result = await h.orchestrator.propose(h.ctx, itemId, {});

    expect(!result.ok && result.error.code).toBe('validation_failed');
    expect(violationsOf(result).map((violation) => violation.code)).toContain(
      'required_agent_missing',
    );
    expect(h.plans.all()).toHaveLength(0);
    expect(eventTypes(h)).toContain('agent_request.recorded');
  });

  it('fails validation when the plan uses an agent the person excluded', async () => {
    const { h, itemId } = await setup();
    await h.orchestrator.recordAgentRequest(h.ctx, itemId, {
      agentKey: 'reviewer',
      mode: 'exclude',
    });
    const result = await h.orchestrator.propose(h.ctx, itemId, {});

    expect(violationsOf(result).map((violation) => violation.code)).toContain(
      'excluded_agent_present',
    );
  });

  it('asks the roster for the package categories and caps the cards given to the agent', async () => {
    const { h, itemId } = await setup();
    h.roster.cards = Array.from({ length: 30 }, (_, index) => ({
      agentKey: `agent-${String(index)}`,
      category: 'Implementer' as const,
      summary: 'Writes code.',
    }));
    await proposed(h, itemId);
    const request = h.roster.rosterRequests[0];
    const call = h.turns.calls.find((entry) => entry.prompt.role === 'orchestrator');
    const context = call?.prompt.context as { roster: readonly unknown[] };

    expect(request?.maxCards).toBe(20);
    expect(request?.cardTokens).toBe(100);
    expect(request?.categories).toEqual(PACKAGE_CATEGORIES);
    expect(context.roster).toHaveLength(20);
  });

  it('allows at most two plan variants at once', async () => {
    const { h, itemId } = await setup();
    await proposed(h, itemId, 'cheaper');
    await proposed(h, itemId, 'thorough');
    const third = await h.orchestrator.propose(h.ctx, itemId, {});

    expect(!third.ok && third.error.code).toBe('precondition_failed');
  });

  it('builds a template plan that still needs approval when the orchestrator is off', async () => {
    const { h, itemId } = await setup({ toggles: { 'orchestrator.enabled': 'off' } });
    const plan = await proposed(h, itemId);

    expect(plan.status).toBe('proposed');
    expect(plan.steps).toEqual(DEFAULT_TEMPLATE.steps);
    expect(h.turns.calls.some((call) => call.prompt.role === 'orchestrator')).toBe(false);
    const withoutToken = await h.orchestrator.approve(h.ctx, plan.planId, { approvalId: '' });
    expect(!withoutToken.ok && withoutToken.error.code).toBe('approval_invalid');
    const approved = await h.orchestrator.approve(h.ctx, plan.planId, {
      approvalId: planToken(h, plan),
    });
    expect(approved.ok && approved.value.status).toBe('approved');
  });
});

describe('OrchestratorService.approve', () => {
  it('consumes an approval bound to the plan hash and moves the item to planned', async () => {
    const { h, itemId } = await setup();
    const plan = await proposed(h, itemId);
    const token = planToken(h, plan);
    const approved = await h.orchestrator.approve(h.ctx, plan.planId, { approvalId: token });

    expect(approved.ok && approved.value.status).toBe('approved');
    expect(approved.ok && approved.value.approvedByToken).toBe(token);
    const item = await h.uow.read((tx) => h.workItems.get(tx, h.ctx.workspaceId, itemId));
    expect(item.ok && item.value?.status).toBe('planned');
    expect(eventTypes(h)).toEqual(expect.arrayContaining(['plan.approved', 'work.state_changed']));
  });

  it('refuses a reused approval token', async () => {
    const { h, itemId } = await setup();
    const first = await proposed(h, itemId, 'cheaper');
    const second = await proposed(h, itemId, 'thorough');
    const token = planToken(h, first);
    await h.orchestrator.approve(h.ctx, first.planId, { approvalId: token });
    const reused = await h.orchestrator.approve(h.ctx, second.planId, { approvalId: token });

    expect(!reused.ok && reused.error.code).toBe('approval_used');
  });

  it('refuses an approval issued for a different plan hash', async () => {
    const { h, itemId } = await setup();
    const plan = await proposed(h, itemId);
    const wrong = h.approvals.issue('plan.approve', { planHash: 'sha256:other' });
    const result = await h.orchestrator.approve(h.ctx, plan.planId, { approvalId: wrong });

    expect(!result.ok && result.error.code).toBe('approval_invalid');
  });

  it('returns stale when the plan has been staled by a changed dossier', async () => {
    const { h, itemId } = await setup();
    const plan = await proposed(h, itemId);
    await h.orchestrator.onDossierStale(h.ctx, { intakeRunId: plan.intakeRunId });
    const result = await h.orchestrator.approve(h.ctx, plan.planId, {
      approvalId: planToken(h, plan),
    });

    expect(!result.ok && result.error.code).toBe('stale');
  });

  it('blocks approval when an agent was excluded after the proposal', async () => {
    const { h, itemId } = await setup();
    const plan = await proposed(h, itemId);
    await h.orchestrator.recordAgentRequest(h.ctx, itemId, {
      agentKey: 'reviewer',
      mode: 'exclude',
    });
    const result = await h.orchestrator.approve(h.ctx, plan.planId, {
      approvalId: planToken(h, plan),
    });

    expect(!result.ok && result.error.code).toBe('validation_failed');
    expect(violationsOf(result).map((violation) => violation.code)).toContain(
      'excluded_agent_present',
    );
  });

  it('reports an unknown plan as not found', async () => {
    const { h } = await setup();
    const result = await h.orchestrator.approve(h.ctx, 'missing', { approvalId: 'x' });

    expect(!result.ok && result.error.code).toBe('not_found');
  });
});

describe('OrchestratorService.amend', () => {
  it('produces a new proposed version with a diff and supersedes the old proposal', async () => {
    const { h, itemId } = await setup();
    const plan = await proposed(h, itemId);
    const amended = await h.orchestrator.amend(h.ctx, plan.planId, [
      { kind: 'set_model_class', stepId: 'review', modelClass: 'verifier' },
    ]);

    expect(amended.ok).toBe(true);
    if (!amended.ok) {
      return;
    }
    expect(amended.value.status).toBe('proposed');
    expect(amended.value.previousPlanId).toBe(plan.planId);
    expect(amended.value.planId).not.toBe(plan.planId);
    expect(amended.value.amendmentDiff?.changedSteps).toEqual([
      { stepId: 'review', fields: ['modelClass'] },
    ]);
    const old = await h.orchestrator.get(h.ctx, plan.planId);
    expect(old.ok && old.value.status).toBe('superseded');
  });

  it('needs a new approval after amending an approved plan', async () => {
    const { h, itemId } = await setup();
    const plan = await proposed(h, itemId);
    await h.orchestrator.approve(h.ctx, plan.planId, { approvalId: planToken(h, plan) });
    const amended = await h.orchestrator.amend(h.ctx, plan.planId, [
      { kind: 'set_repository', stepId: 'implement', repository: 'acme/app' },
    ]);

    expect(amended.ok && amended.value.status).toBe('proposed');
    expect(amended.ok && amended.value.approvalId).toBeNull();
    const original = await h.orchestrator.get(h.ctx, plan.planId);
    expect(original.ok && original.value.status).toBe('approved');
    if (!amended.ok) {
      return;
    }
    const approved = await h.orchestrator.approve(h.ctx, amended.value.planId, {
      approvalId: planToken(h, amended.value),
    });
    expect(approved.ok && approved.value.status).toBe('approved');
    const superseded = await h.orchestrator.get(h.ctx, plan.planId);
    expect(superseded.ok && superseded.value.status).toBe('superseded');
  });

  it('needs a waiver reason to remove a required agent and records the waiver', async () => {
    const { h, itemId } = await setup();
    h.blueprints.current = { ...DEFAULT_TEMPLATE, mandatoryGates: [] };
    await h.orchestrator.recordAgentRequest(h.ctx, itemId, {
      agentKey: 'reviewer',
      mode: 'require',
    });
    const plan = await proposed(h, itemId);

    const withoutReason = await h.orchestrator.amend(h.ctx, plan.planId, [
      { kind: 'remove_step', stepId: 'review' },
    ]);
    expect(!withoutReason.ok && withoutReason.error.code).toBe('validation_failed');

    const waived = await h.orchestrator.amend(h.ctx, plan.planId, [
      { kind: 'remove_step', stepId: 'review', waiverReason: 'covered by the pairing session' },
    ]);
    expect(waived.ok).toBe(true);
    if (!waived.ok) {
      return;
    }
    expect(waived.value.waivers).toEqual([
      { agent: 'reviewer', reason: 'covered by the pairing session' },
    ]);
    expect(h.requests.all().find((row) => row.agentKey === 'reviewer')?.waivedByPlanId).toBe(
      waived.value.planId,
    );
  });

  it('refuses to remove a mandatory gate step', async () => {
    const { h, itemId } = await setup();
    const plan = await proposed(h, itemId);
    const result = await h.orchestrator.amend(h.ctx, plan.planId, [
      { kind: 'remove_step', stepId: 'review' },
    ]);

    expect(!result.ok && result.error.code).toBe('validation_failed');
    expect(violationsOf(result).map((violation) => violation.code)).toContain('gate_removed');
  });

  it('rejects an unknown model class and an empty edit list', async () => {
    const { h, itemId } = await setup();
    const plan = await proposed(h, itemId);
    const unknown = await h.orchestrator.amend(h.ctx, plan.planId, [
      { kind: 'set_model_class', stepId: 'review', modelClass: 'mystery' },
    ]);
    const empty = await h.orchestrator.amend(h.ctx, plan.planId, []);

    expect(!unknown.ok && unknown.error.code).toBe('validation_failed');
    expect(!empty.ok && empty.error.code).toBe('validation_failed');
  });

  it('serialises steps when parallelism is limited to one', async () => {
    const { h, itemId } = await setup();
    h.blueprints.current = {
      ...DEFAULT_TEMPLATE,
      steps: [
        {
          id: 'first',
          role: 'Implementer',
          blueprint: 'implementer@1',
          modelClass: 'fast-coder',
          dependsOn: [],
        },
        {
          id: 'second',
          role: 'Implementer',
          blueprint: 'implementer@1',
          modelClass: 'fast-coder',
          dependsOn: [],
        },
        {
          id: 'review',
          role: 'Reviewer',
          blueprint: 'reviewer@1',
          modelClass: 'reviewer',
          dependsOn: ['first', 'second'],
        },
      ],
    };
    const plan = await proposed(h, itemId);
    const amended = await h.orchestrator.amend(h.ctx, plan.planId, [
      { kind: 'set_parallelism', value: 1 },
    ]);

    expect(
      amended.ok && amended.value.steps.find((step) => step.id === 'second')?.dependsOn,
    ).toEqual(['first']);
  });
});

describe('OrchestratorService.reject and staleness', () => {
  it('rejects a proposed plan with a reason', async () => {
    const { h, itemId } = await setup();
    const plan = await proposed(h, itemId);
    const empty = await h.orchestrator.reject(h.ctx, plan.planId, '  ');
    const rejected = await h.orchestrator.reject(h.ctx, plan.planId, 'wrong approach');

    expect(!empty.ok && empty.error.code).toBe('validation_failed');
    expect(rejected.ok && rejected.value.status).toBe('rejected');
    expect(rejected.ok && rejected.value.rejectionReason).toBe('wrong approach');
  });

  it('stales proposed plans and approved plans that have not started', async () => {
    const { h, itemId } = await setup();
    const first = await proposed(h, itemId, 'cheaper');
    const second = await proposed(h, itemId, 'thorough');
    await h.orchestrator.approve(h.ctx, first.planId, { approvalId: planToken(h, first) });

    const staled = await h.orchestrator.onDossierStale(h.ctx, { intakeRunId: first.intakeRunId });
    expect(staled.ok && staled.value.staled).toBe(2);
    const after = await h.orchestrator.get(h.ctx, second.planId);
    expect(after.ok && after.value.status).toBe('stale');
    expect(eventTypes(h).filter((type) => type === 'plan.stale')).toHaveLength(2);
  });

  it('leaves an approved plan alone once a run has started from it', async () => {
    const { h, itemId } = await setup();
    const plan = await proposed(h, itemId);
    const approved = await h.orchestrator.approve(h.ctx, plan.planId, {
      approvalId: planToken(h, plan),
    });
    if (!approved.ok) {
      throw new Error(approved.error.message);
    }
    await h.uow.run((tx) =>
      h.plans.update(
        tx,
        {
          ...approved.value,
          startedAt: '2026-03-01T10:00:00.000Z',
          version: approved.value.version + 1,
        },
        approved.value.version,
      ),
    );
    const staled = await h.orchestrator.onDossierStale(h.ctx, { intakeRunId: plan.intakeRunId });

    expect(staled.ok && staled.value.staled).toBe(0);
  });
});
