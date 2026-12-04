// SPDX-License-Identifier: Apache-2.0
/**
 * `eval` commands. `eval <blueprint key>` is the default subcommand; `baseline` and `run` are
 * reserved names and never blueprint keys. The CLI starts evaluations and reads their results;
 * the results themselves are produced by the evaluation role on the server.
 */

import { appError, assertNever } from '@ambrosio/kernel';
import {
  EVAL_ARMS,
  EVAL_RUN_KINDS,
  EvalRunResponse,
  EvalRunViewSchema,
  NamespacedKeySchema,
  UuidSchema,
  compileValidator,
  validate,
  type EVAL_RUN_STATUSES,
  type EvalRunView,
} from '@ambrosio/schemas';
import type { Command } from 'commander';

import type { ApiClient } from '../client.js';
import type { CliContext, CommandModule } from '../context.js';
import { renderTable } from '../output.js';
import { CliExecutionError } from '../program.js';

import { throwOnErr } from './infra-shared.js';
import { registerReadoutV2Subcommand } from './readout-v2.js';

export const EVAL_RESERVED_NAMES = ['baseline', 'run'] as const;
export const EVAL_POLL_INTERVAL_MS = 2_000 as const;
const EVAL_POLL_MAX_ATTEMPTS = 900;
const BLUEPRINT_EVAL_PASSED = 'passed';

const blueprintRunValidator = compileValidator(EvalRunResponse);
const viewValidator = compileValidator(EvalRunViewSchema);

type RunOptions = {
  readonly kind?: string;
  readonly arm?: readonly string[];
  readonly maxCost?: string;
  readonly wait?: boolean;
  readonly golden?: string;
};
type BaselineOptions = { readonly maxCost?: string; readonly wait?: boolean };

function invalid(message: string, details?: Record<string, unknown>): never {
  throw new CliExecutionError(appError('validation_failed', message, details));
}

function parseMaxCost(raw: string | undefined): number | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    return invalid('--max-cost must be a number of dollars, zero or more');
  }
  return value;
}

async function cmdBlueprint(ctx: CliContext, key: string): Promise<void> {
  if (EVAL_RESERVED_NAMES.some((reserved) => reserved === key)) {
    invalid(`"${key}" is a reserved name, not a blueprint key`);
  }
  if (!validate(NamespacedKeySchema, key).ok) {
    invalid('The blueprint key must look like namespace/name', { key });
  }
  const client = throwOnErr(await ctx.client());
  const run = throwOnErr(
    await client.request('POST', '/blueprints/{key}/evals/run', {
      params: { key },
      body: {},
      schema: blueprintRunValidator,
    }),
  );
  ctx.output.success(run, () => `eval ${run.id} of ${run.blueprintKey}: ${run.status}`);
  if (run.status !== BLUEPRINT_EVAL_PASSED) {
    throw new CliExecutionError(
      appError('precondition_failed', `The blueprint evaluation did not pass (${run.status})`, {
        status: run.status,
      }),
    );
  }
}

async function settle(
  ctx: CliContext,
  client: ApiClient,
  started: EvalRunView,
  wait: boolean,
): Promise<EvalRunView> {
  let view = started;
  for (
    let attempt = 1;
    wait &&
    (view.status === 'queued' || view.status === 'running') &&
    attempt <= EVAL_POLL_MAX_ATTEMPTS;
    attempt += 1
  ) {
    await ctx.sleep(EVAL_POLL_INTERVAL_MS);
    view = throwOnErr(
      await client.request('GET', '/eval/runs/{id}', {
        params: { id: started.id },
        schema: viewValidator,
      }),
    );
  }
  return view;
}

function formatNumber(value: number | null): string {
  return value === null ? 'n/a' : value.toFixed(3);
}

function renderView(ctx: CliContext, view: EvalRunView): string {
  const metrics = renderTable(
    view.metrics.map((metric) => ({
      arm: metric.arm,
      stratum: metric.stratum,
      correct: `${metric.numerator}/${metric.denominator}`,
      accuracy: formatNumber(metric.accuracy),
    })),
    [
      { header: 'Arm', key: 'arm' },
      { header: 'Stratum', key: 'stratum' },
      { header: 'Correct', key: 'correct' },
      { header: 'Accuracy', key: 'accuracy' },
    ],
    { useColor: ctx.output.useColor },
  );
  const failures =
    view.failureLabels.length === 0
      ? 'none'
      : view.failureLabels.map((entry) => `${entry.label} ${entry.count}`).join(', ');
  return [
    `eval run ${view.id} (${view.kind}): ${view.status}`,
    metrics,
    `failure labels: ${failures}`,
    `ACC ${formatNumber(view.continual.acc)}  BWT ${formatNumber(view.continual.bwt)}  FWT ${formatNumber(view.continual.fwt)}`,
  ].join('\n');
}

function report(ctx: CliContext, view: EvalRunView, wait: boolean): void {
  ctx.output.success(view, () => renderView(ctx, view));
  const status: (typeof EVAL_RUN_STATUSES)[number] = view.status;
  switch (status) {
    case 'failed':
      throw new CliExecutionError(appError('external_failed', 'The evaluation run failed'));
    case 'queued':
    case 'running':
      if (wait) {
        throw new CliExecutionError(
          appError('timeout', 'The evaluation run did not finish in time', { status }),
        );
      }
      return;
    case 'completed': {
      const failures = view.failureLabels.reduce((sum, entry) => sum + entry.count, 0);
      if (failures > 0) {
        throw new CliExecutionError(
          appError('precondition_failed', 'The evaluation run recorded failures', { failures }),
        );
      }
      return;
    }
    default:
      assertNever(status);
  }
}

async function cmdBaseline(ctx: CliContext, opts: BaselineOptions): Promise<void> {
  const maxCostUsd = parseMaxCost(opts.maxCost);
  const client = throwOnErr(await ctx.client());
  const started = throwOnErr(
    await client.request('POST', '/eval/baseline', {
      body: maxCostUsd === undefined ? {} : { maxCostUsd },
      schema: viewValidator,
    }),
  );
  report(ctx, await settle(ctx, client, started, opts.wait !== false), opts.wait !== false);
}

async function cmdRun(ctx: CliContext, opts: RunOptions): Promise<void> {
  const kind = EVAL_RUN_KINDS.find((value) => value === (opts.kind ?? 'full'));
  if (kind === undefined) {
    return invalid(`--kind must be one of ${EVAL_RUN_KINDS.join(', ')}`, { kind: opts.kind });
  }
  const arms = (opts.arm ?? []).map((raw) => {
    const arm = EVAL_ARMS.find((value) => value === raw);
    if (arm === undefined) {
      return invalid(`--arm must be one of ${EVAL_ARMS.join(', ')}`, { arm: raw });
    }
    return arm;
  });
  const maxCostUsd = parseMaxCost(opts.maxCost);
  if (opts.golden !== undefined && !validate(UuidSchema, opts.golden).ok) {
    invalid('--golden must be a golden set id', { golden: opts.golden });
  }
  const client = throwOnErr(await ctx.client());
  const started = throwOnErr(
    await client.request('POST', '/eval/runs', {
      body: {
        kind,
        ...(arms.length === 0 ? {} : { arms }),
        ...(maxCostUsd === undefined ? {} : { maxCostUsd }),
        ...(opts.golden === undefined ? {} : { goldenSetId: opts.golden }),
      },
      schema: viewValidator,
    }),
  );
  report(ctx, await settle(ctx, client, started, opts.wait !== false), opts.wait !== false);
}

function collect(value: string, previous: readonly string[] | undefined): string[] {
  return [...(previous ?? []), value];
}

export const evalCommand: CommandModule = {
  name: 'eval',
  register(program: Command, ctx: CliContext): void {
    const evalGroup = program.command('eval').description('Evaluations');
    evalGroup
      .command('blueprint', { isDefault: true })
      .description('Run the evaluations of a blueprint; exits non-zero on a failure or regression')
      .argument('<key>', 'Blueprint key')
      .action(async (key: string) => {
        await cmdBlueprint(ctx, key);
      });
    evalGroup
      .command('baseline')
      .description('Start the baseline evaluation')
      .option('--max-cost <usd>', 'Spending limit in dollars')
      .option('--no-wait', 'Print the run as started without waiting for it to finish')
      .action(async (opts: BaselineOptions) => {
        await cmdBaseline(ctx, opts);
      });
    evalGroup
      .command('run')
      .description('Start an evaluation run and print per-stratum results')
      .option('--kind <kind>', `Run kind: ${EVAL_RUN_KINDS.join(', ')}`)
      .option('--arm <arm>', `Arm to include, repeatable: ${EVAL_ARMS.join(', ')}`, collect)
      .option('--golden <id>', 'Golden set to evaluate against')
      .option('--max-cost <usd>', 'Spending limit in dollars')
      .option('--no-wait', 'Print the run as started without waiting for it to finish')
      .action(async (opts: RunOptions) => {
        await cmdRun(ctx, opts);
      });
    registerReadoutV2Subcommand(evalGroup, ctx);
  },
};
