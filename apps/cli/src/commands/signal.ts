// SPDX-License-Identifier: Apache-2.0
/**
 * `signal` commands: read the signal inbox, act on a signal card and edit the triage rules.
 * Signals are data about the outside world; acting on one only starts the workflow the card names.
 */

import {
  IgnoreSignalResponse,
  ProceedSignalResponse,
  PutSignalRulesRequest,
  SIGNAL_MUTE_CHOICES,
  SIGNAL_STATUSES,
  SIGNAL_URGENCIES,
  SignalActionSchema,
  SignalListResponse,
  SignalRulesResponse,
  compileValidator,
  validate,
} from '@ambrosio/schemas';
import type { Command } from 'commander';

import type { CliContext, CommandModule } from '../context.js';
import { renderTable } from '../output.js';

import { throwOnErr } from './infra-shared.js';
import {
  describeRecord,
  failWith,
  invalid,
  nextPageHint,
  pickChoice,
  readYamlFile,
  requireText,
  requireUuid,
} from './platform-support.js';

const listValidator = compileValidator(SignalListResponse);
const proceedValidator = compileValidator(ProceedSignalResponse);
const ignoreValidator = compileValidator(IgnoreSignalResponse);
const rulesValidator = compileValidator(SignalRulesResponse);

type ListOptions = {
  readonly priority?: string;
  readonly status?: string;
  readonly cursor?: string;
};
type ProceedOptions = { readonly choice?: string; readonly approval?: string };
type IgnoreOptions = { readonly mute?: string };
type RulesSetOptions = { readonly file?: string };

function signalId(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return invalid('The signal id must not be empty');
  }
  return trimmed;
}

async function cmdList(ctx: CliContext, opts: ListOptions): Promise<void> {
  const priority =
    opts.priority === undefined
      ? undefined
      : pickChoice(SIGNAL_URGENCIES, opts.priority, '--priority');
  const status =
    opts.status === undefined ? undefined : pickChoice(SIGNAL_STATUSES, opts.status, '--status');
  const client = throwOnErr(await ctx.client());
  const listed = throwOnErr(
    await client.request('GET', '/signals', {
      query: { priority, status, cursor: opts.cursor },
      schema: listValidator,
    }),
  );
  ctx.output.success(
    listed,
    () =>
      renderTable(
        listed.items.map((item) => ({
          id: item.id,
          priority: item.priority,
          status: item.status,
          received: item.receivedAt,
          summary: item.card.triage.summarySte100,
        })),
        [
          { header: 'Signal', key: 'id' },
          { header: 'Priority', key: 'priority' },
          { header: 'Status', key: 'status' },
          { header: 'Received', key: 'received' },
          { header: 'Summary', key: 'summary' },
        ],
        { useColor: ctx.output.useColor },
      ) + nextPageHint(listed.nextCursor),
  );
}

async function cmdProceed(ctx: CliContext, rawId: string, opts: ProceedOptions): Promise<void> {
  const id = signalId(rawId);
  const choice = requireText(opts.choice, '--choice');
  if (!validate(SignalActionSchema, choice).ok) {
    invalid(
      '--choice must be run:<workflow-key>, choose_workflow, park_in_hub, ignore_once or mute_rule:<24h|7d|always>',
      { choice },
    );
  }
  const approvalId =
    opts.approval === undefined ? undefined : requireUuid(opts.approval, '--approval');
  const client = throwOnErr(await ctx.client());
  const result = throwOnErr(
    await client.request('POST', '/signals/{id}/proceed', {
      params: { id },
      body: { choice, ...(approvalId === undefined ? {} : { approvalId }) },
      schema: proceedValidator,
    }),
  );
  ctx.output.success(result, () => describeRecord(result));
}

async function cmdIgnore(ctx: CliContext, rawId: string, opts: IgnoreOptions): Promise<void> {
  const id = signalId(rawId);
  const mute =
    opts.mute === undefined ? undefined : pickChoice(SIGNAL_MUTE_CHOICES, opts.mute, '--mute');
  const client = throwOnErr(await ctx.client());
  const result = throwOnErr(
    await client.request('POST', '/signals/{id}/ignore', {
      params: { id },
      body: mute === undefined ? {} : { mute },
      schema: ignoreValidator,
    }),
  );
  ctx.output.success(result, () => `signal ${result.id} is ${result.status}`);
}

async function cmdRulesShow(ctx: CliContext): Promise<void> {
  const client = throwOnErr(await ctx.client());
  const rules = throwOnErr(
    await client.request('GET', '/signals/rules', { schema: rulesValidator }),
  );
  ctx.output.success(rules, () =>
    renderTable(
      rules.items.map((rule) => ({
        id: rule.id,
        order: String(rule.priorityOrder),
        policy: rule.policy,
      })),
      [
        { header: 'Rule', key: 'id' },
        { header: 'Order', key: 'order' },
        { header: 'Policy', key: 'policy' },
      ],
      { useColor: ctx.output.useColor },
    ),
  );
}

async function cmdRulesSet(ctx: CliContext, opts: RulesSetOptions): Promise<void> {
  const parsed = await readYamlFile(requireText(opts.file, '--file'), 'The rules file');
  const body = Array.isArray(parsed) ? { rules: parsed } : parsed;
  const checked = validate(PutSignalRulesRequest, body);
  if (!checked.ok) {
    failWith(checked.error);
  }
  const client = throwOnErr(await ctx.client());
  const saved = throwOnErr(
    await client.request('PUT', '/signals/rules', { body: checked.value, schema: rulesValidator }),
  );
  ctx.output.success(saved, () => `saved ${saved.items.length} signal rules`);
}

export const signalCommand: CommandModule = {
  name: 'signal',
  register(program: Command, ctx: CliContext): void {
    const signal = program.command('signal').description('Signal inbox and triage rules');

    signal
      .command('list')
      .description('List signals')
      .option('--priority <priority>', `Priority: ${SIGNAL_URGENCIES.join(', ')}`)
      .option('--status <status>', `Status: ${SIGNAL_STATUSES.join(', ')}`)
      .option('--cursor <cursor>', 'Continue from the cursor of a previous page')
      .action(async (opts: ListOptions) => {
        await cmdList(ctx, opts);
      });

    signal
      .command('proceed')
      .description('Act on a signal card')
      .argument('<id>', 'Signal id')
      .requiredOption('--choice <choice>', 'One of the actions on the card')
      .option('--approval <id>', 'Approval issued in the console, when the workflow needs one')
      .action(async (id: string, opts: ProceedOptions) => {
        await cmdProceed(ctx, id, opts);
      });

    signal
      .command('ignore')
      .description('Ignore a signal')
      .argument('<id>', 'Signal id')
      .option('--mute <for>', `Also mute similar signals: ${SIGNAL_MUTE_CHOICES.join(', ')}`)
      .action(async (id: string, opts: IgnoreOptions) => {
        await cmdIgnore(ctx, id, opts);
      });

    const rules = signal.command('rules').description('Triage rules');
    rules
      .command('show')
      .description('Show the rules')
      .action(async () => {
        await cmdRulesShow(ctx);
      });
    rules
      .command('set')
      .description('Replace the rules with the contents of a YAML file')
      .requiredOption('--file <path>', 'Rules YAML file')
      .action(async (opts: RulesSetOptions) => {
        await cmdRulesSet(ctx, opts);
      });
  },
};
