// SPDX-License-Identifier: Apache-2.0
/** `run` commands: start a workflow run from an approved plan and cancel a run. */

import { appError, type AppError } from '@ambrosio/kernel';
import {
  IntakeRunResponse,
  NamespacedKeySchema,
  PlanResponse,
  RunResponse,
  UuidSchema,
  WorkItemResponse,
  compileValidator,
  validate,
} from '@ambrosio/schemas';
import type { Command } from 'commander';

import type { CliContext, CommandModule } from '../context.js';
import { CliExecutionError } from '../program.js';

import { throwOnErr } from './infra-shared.js';

/** Reason recorded when a run is cancelled without one. */
export const DEFAULT_CANCEL_REASON = 'Cancelled from the command line';

const planValidator = compileValidator(PlanResponse);
const intakeValidator = compileValidator(IntakeRunResponse);
const runValidator = compileValidator(RunResponse);
const workItemValidator = compileValidator(WorkItemResponse);

type StartOptions = {
  readonly workflow: string;
  readonly use: string[];
  readonly skip: string[];
  readonly plan?: string;
};

type CancelOptions = { readonly reason?: string };

function fail(error: AppError): never {
  throw new CliExecutionError(error);
}

function uuid(raw: string, what: string): string {
  const checked = validate(UuidSchema, raw);
  if (!checked.ok) {
    return fail(appError('validation_failed', `The ${what} must be given by its id`));
  }
  return checked.value;
}

function agentKeys(values: readonly string[], flag: string): string[] {
  for (const value of values) {
    if (!validate(NamespacedKeySchema, value).ok) {
      fail(
        appError('validation_failed', `${flag} needs an agent key such as team/reviewer`, {
          value,
        }),
      );
    }
  }
  return [...values];
}

function collect(value: string, previous: string[]): string[] {
  return [...previous, value];
}

async function cmdRunStart(
  ctx: CliContext,
  rawWorkItem: string,
  opts: StartOptions,
): Promise<void> {
  const workItemId = uuid(rawWorkItem, 'work item');
  if (!validate(NamespacedKeySchema, opts.workflow).ok) {
    fail(
      appError('validation_failed', '--workflow needs a workflow key such as team/feature', {
        workflow: opts.workflow,
      }),
    );
  }
  const use = agentKeys(opts.use, '--use');
  const skip = agentKeys(opts.skip, '--skip');
  const both = use.filter((key) => skip.includes(key));
  if (both.length > 0) {
    fail(
      appError('validation_failed', 'An agent cannot be both used and skipped', { agents: both }),
    );
  }

  const client = throwOnErr(await ctx.client());
  let planId: string | undefined;
  if (opts.plan !== undefined) {
    planId = uuid(opts.plan, 'plan');
  } else {
    const item = throwOnErr(
      await client.request('GET', '/work-items/{id}', {
        params: { id: workItemId },
        schema: workItemValidator,
      }),
    );
    planId = item.activePlanId;
  }
  if (planId === undefined) {
    fail(
      appError('precondition_failed', 'This work item has no approved plan', {
        hint: 'Approve a plan first with `ambrosio plan approve <plan>`',
      }),
    );
  }
  const plan = throwOnErr(
    await client.request('GET', '/plans/{id}', {
      params: { id: planId },
      schema: planValidator,
    }),
  );
  if (plan.status !== 'approved') {
    fail(
      appError('precondition_failed', `The plan is ${plan.status}, not approved`, {
        hint: 'Approve a plan first with `ambrosio plan approve <plan>`',
      }),
    );
  }
  if (plan.stale) {
    fail(appError('stale', 'This plan is stale for the current intake', { planId: plan.id }));
  }
  const intake = throwOnErr(
    await client.request('GET', '/intake/{id}', {
      params: { id: plan.intakeRunId },
      schema: intakeValidator,
    }),
  );
  if (intake.workItemId !== workItemId) {
    fail(
      appError('precondition_failed', 'This plan does not belong to the given work item', {
        planId: plan.id,
        workItemId,
      }),
    );
  }

  const run = throwOnErr(
    await client.request('POST', '/runs', {
      body: {
        workItemId,
        workflowKey: opts.workflow,
        planId: plan.id,
        ...(use.length > 0 ? { use } : {}),
        ...(skip.length > 0 ? { exclude: skip } : {}),
      },
      schema: runValidator,
    }),
  );
  ctx.output.success(run, () => `run ${run.id} ${run.status} (${run.workflowKey})`);
}

async function cmdRunCancel(ctx: CliContext, rawRun: string, opts: CancelOptions): Promise<void> {
  const runId = uuid(rawRun, 'run');
  const reason = (opts.reason ?? DEFAULT_CANCEL_REASON).trim();
  if (reason.length === 0) {
    fail(appError('validation_failed', '--reason must not be empty'));
  }
  const client = throwOnErr(await ctx.client());
  const run = throwOnErr(
    await client.request('POST', '/runs/{id}/cancel', {
      params: { id: runId },
      body: { reason },
      schema: runValidator,
    }),
  );
  ctx.output.success(run, () => `run ${run.id} ${run.status}`);
}

export const runCommands: CommandModule = {
  name: 'run',
  register(program: Command, ctx: CliContext): void {
    const run = program.command('run').description('Workflow runs');

    run
      .command('start')
      .description('Start a workflow run from the approved plan of a work item')
      .argument('<work-item>', 'Work item id')
      .requiredOption('--workflow <key>', 'Workflow key')
      .option('--use <agent>', 'Agent the run must use; repeat for several', collect, [])
      .option('--skip <agent>', 'Agent the run must not use; repeat for several', collect, [])
      .option('--plan <id>', 'Plan to run; defaults to the active plan of the work item')
      .action(async (workItem: string, opts: StartOptions) => {
        await cmdRunStart(ctx, workItem, opts);
      });

    run
      .command('cancel')
      .description('Cancel a run')
      .argument('<run>', 'Run id')
      .option('--reason <text>', 'Why the run is cancelled')
      .action(async (id: string, opts: CancelOptions) => {
        await cmdRunCancel(ctx, id, opts);
      });
  },
};
