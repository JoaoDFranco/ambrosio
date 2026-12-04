// SPDX-License-Identifier: Apache-2.0
/**
 * `plan` commands: approve an orchestration plan.
 *
 * Approval is bound to the exact plan hash. A plan that is stale, rests on an unconfirmed dossier
 * or leaves a blocking question open is never offered for approval.
 */

import { appError, type AppError } from '@ambrosio/kernel';
import {
  IntakeRunResponse,
  PlanResponse,
  UuidSchema,
  WorkItemResponse,
  compileValidator,
  validate,
} from '@ambrosio/schemas';
import type { Command } from 'commander';

import type { CliContext, CommandModule } from '../context.js';
import { CliExecutionError } from '../program.js';

import { requestApproval } from './approval-flow.js';
import { throwOnErr } from './infra-shared.js';

const planValidator = compileValidator(PlanResponse);
const intakeValidator = compileValidator(IntakeRunResponse);
const workItemValidator = compileValidator(WorkItemResponse);

type ApproveOptions = { readonly approval?: string };

function fail(error: AppError): never {
  throw new CliExecutionError(error);
}

async function cmdPlanApprove(
  ctx: CliContext,
  rawPlan: string,
  opts: ApproveOptions,
): Promise<void> {
  const planId = validate(UuidSchema, rawPlan);
  if (!planId.ok) {
    fail(appError('validation_failed', 'The plan must be given by its id'));
  }
  const client = throwOnErr(await ctx.client());
  const plan = throwOnErr(
    await client.request('GET', '/plans/{id}', {
      params: { id: planId.value },
      schema: planValidator,
    }),
  );
  if (plan.status === 'approved') {
    ctx.output.success(plan, () => `plan ${plan.id} is already approved`);
    return;
  }
  if (plan.status === 'rejected' || plan.status === 'superseded') {
    fail(appError('precondition_failed', `This plan was ${plan.status} and cannot be approved`));
  }

  const intake = throwOnErr(
    await client.request('GET', '/intake/{id}', {
      params: { id: plan.intakeRunId },
      schema: intakeValidator,
    }),
  );
  const workItem = throwOnErr(
    await client.request('GET', '/work-items/{id}', {
      params: { id: intake.workItemId },
      schema: workItemValidator,
    }),
  );

  const stale = plan.stale || plan.status === 'stale' || intake.stale;
  const reasons: string[] = [];
  if (stale) {
    reasons.push('the plan is stale: the intake changed after the plan was written');
  }
  if (
    intake.dossier === null ||
    intake.dossierHash !== plan.dossierHash ||
    workItem.intakeSubstate !== 'confirmed'
  ) {
    reasons.push('the intake dossier is not confirmed');
  }
  const openBlocking = intake.questions.filter(
    (question) => question.blocking && (question.status === 'open' || question.status === 'sent'),
  );
  if (openBlocking.length > 0 || plan.plan.intake.openBlockingQuestions > 0) {
    const count = Math.max(openBlocking.length, plan.plan.intake.openBlockingQuestions);
    reasons.push(`${count} blocking question${count === 1 ? ' is' : 's are'} still open`);
  }
  if (reasons.length > 0) {
    fail(
      appError(stale ? 'stale' : 'precondition_failed', reasons.join('; '), {
        reasons,
        openQuestions: openBlocking.map((question) => question.text),
      }),
    );
  }

  const grant = throwOnErr(
    await requestApproval(ctx, {
      action: 'plan.approve',
      payload: { planHash: plan.planHash },
      binding: {},
      approvalId: opts.approval,
    }),
  );
  const approved = throwOnErr(
    await client.request('POST', '/plans/{id}/approve', {
      params: { id: plan.id },
      body: { planHash: plan.planHash, approvalId: grant.approvalId },
      schema: planValidator,
    }),
  );
  ctx.output.success(approved, () => `plan ${approved.id} ${approved.status}`);
}

export const planCommands: CommandModule = {
  name: 'plan',
  register(program: Command, ctx: CliContext): void {
    const plan = program.command('plan').description('Orchestration plans');
    plan
      .command('approve')
      .description('Approve a plan after you review its exact hash')
      .argument('<plan>', 'Plan id')
      .option('--approval <id>', 'Use an approval issued in the console')
      .action(async (id: string, opts: ApproveOptions) => {
        await cmdPlanApprove(ctx, id, opts);
      });
  },
};
