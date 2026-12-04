// SPDX-License-Identifier: Apache-2.0
/**
 * `changeset` commands: list, inspect, gate, publish and revert one changeset at a time.
 * Publishing past a quality block needs a reason and an approval; a safety block is never
 * publishable.
 */

import { appError, assertNever } from '@ambrosio/kernel';
import {
  ChangesetListResponse,
  ChangesetSchema,
  GateChangesetResponse,
  UuidSchema,
  compileValidator,
  validate,
  type Changeset,
} from '@ambrosio/schemas';
import type { Command } from 'commander';

import type { CliContext, CommandModule } from '../context.js';
import { renderTable } from '../output.js';
import { CliExecutionError } from '../program.js';

import { requestApproval } from './approval-flow.js';
import { throwOnErr } from './infra-shared.js';

const LIST_STATUSES = ['staged', 'published', 'reverted'] as const;
const REASON_MAX = 2_000;

const listValidator = compileValidator(ChangesetListResponse);
const changesetValidator = compileValidator(ChangesetSchema);
const gateValidator = compileValidator(GateChangesetResponse);

type ListOptions = { readonly status?: string };
type PublishOptions = { readonly overrideReason?: string; readonly approval?: string };

function invalid(message: string, details?: Record<string, unknown>): never {
  throw new CliExecutionError(appError('validation_failed', message, details));
}

function checkedId(id: string): string {
  if (!validate(UuidSchema, id).ok) {
    return invalid('The changeset must be given as an id', { id });
  }
  return id;
}

function describe(changeset: Changeset): string {
  const gate = changeset.gateOutcome ?? 'not gated';
  return `changeset ${changeset.id}: ${changeset.status}, gate ${gate}, ${changeset.proposalIds.length} proposal(s)`;
}

async function cmdList(ctx: CliContext, opts: ListOptions): Promise<void> {
  const status =
    opts.status === undefined ? undefined : LIST_STATUSES.find((s) => s === opts.status);
  if (opts.status !== undefined && status === undefined) {
    invalid(`--status must be one of ${LIST_STATUSES.join(', ')}`, { status: opts.status });
  }
  const client = throwOnErr(await ctx.client());
  const listed = throwOnErr(
    await client.request('GET', '/changesets', { query: { status }, schema: listValidator }),
  );
  ctx.output.success(listed, () =>
    renderTable(
      listed.items.map((item) => ({
        id: item.id,
        status: item.status,
        gate: item.gateOutcome ?? '',
        proposals: item.proposalIds.length,
        created: item.createdAt,
      })),
      [
        { header: 'Changeset', key: 'id' },
        { header: 'Status', key: 'status' },
        { header: 'Gate', key: 'gate' },
        { header: 'Proposals', key: 'proposals' },
        { header: 'Created', key: 'created' },
      ],
      { useColor: ctx.output.useColor },
    ),
  );
}

async function cmdShow(ctx: CliContext, id: string): Promise<void> {
  checkedId(id);
  const client = throwOnErr(await ctx.client());
  const changeset = throwOnErr(
    await client.request('GET', '/changesets/{id}', {
      params: { id },
      schema: changesetValidator,
    }),
  );
  ctx.output.success(changeset, () =>
    [
      describe(changeset),
      `batch hash: ${changeset.batchHash}`,
      `created: ${changeset.createdAt}`,
      `published: ${changeset.publishedAt ?? 'not published'}`,
      ...changeset.proposalIds.map((proposal) => `  proposal ${proposal}`),
    ].join('\n'),
  );
}

async function cmdGate(ctx: CliContext, id: string): Promise<void> {
  checkedId(id);
  const client = throwOnErr(await ctx.client());
  const gated = throwOnErr(
    await client.request('POST', '/changesets/{id}/gate', {
      params: { id },
      body: {},
      schema: gateValidator,
    }),
  );
  ctx.output.success(gated, () =>
    [
      `changeset ${gated.id}: ${gated.outcome}`,
      ...gated.failingQuestions.map((question) => `  failing: ${question}`),
    ].join('\n'),
  );
  switch (gated.outcome) {
    case 'pass':
      return;
    case 'quality_block':
    case 'safety_block':
      throw new CliExecutionError(
        appError('precondition_failed', `The regression gate answered ${gated.outcome}`, {
          outcome: gated.outcome,
        }),
      );
    default:
      assertNever(gated.outcome);
  }
}

async function cmdPublish(ctx: CliContext, id: string, opts: PublishOptions): Promise<void> {
  checkedId(id);
  const reason = opts.overrideReason?.trim();
  if (
    opts.overrideReason !== undefined &&
    (reason === undefined || reason.length === 0 || reason.length > REASON_MAX)
  ) {
    invalid(`--override-reason must be 1 to ${REASON_MAX} characters`);
  }
  const client = throwOnErr(await ctx.client());
  const current = throwOnErr(
    await client.request('GET', '/changesets/{id}', {
      params: { id },
      schema: changesetValidator,
    }),
  );
  if (current.gateOutcome === 'safety_block') {
    throw new CliExecutionError(
      appError('conflict', 'This changeset is blocked on safety and cannot be published', {
        outcome: 'safety_block',
      }),
    );
  }
  if (current.gateOutcome === 'quality_block') {
    if (reason === undefined) {
      invalid('The changeset is blocked on quality; publishing needs --override-reason "<text>"');
    }
    const grant = throwOnErr(
      await requestApproval(ctx, {
        action: 'changeset.override_quality',
        payload: { changesetId: id, batchHash: current.batchHash, reason },
        binding: {},
        approvalId: opts.approval,
      }),
    );
    const published = throwOnErr(
      await client.request('POST', '/changesets/{id}/publish', {
        params: { id },
        body: { reason, approvalId: grant.approvalId },
        schema: changesetValidator,
      }),
    );
    ctx.output.success(published, () => describe(published));
    return;
  }
  if (reason !== undefined) {
    invalid('--override-reason applies only to a changeset blocked on quality');
  }
  const published = throwOnErr(
    await client.request('POST', '/changesets/{id}/publish', {
      params: { id },
      body: {},
      schema: changesetValidator,
    }),
  );
  ctx.output.success(published, () => describe(published));
}

async function cmdRevert(ctx: CliContext, id: string): Promise<void> {
  checkedId(id);
  const client = throwOnErr(await ctx.client());
  const reverted = throwOnErr(
    await client.request('POST', '/changesets/{id}/revert', {
      params: { id },
      body: {},
      schema: changesetValidator,
    }),
  );
  ctx.output.success(reverted, () => describe(reverted));
}

export const changesetCommand: CommandModule = {
  name: 'changeset',
  register(program: Command, ctx: CliContext): void {
    const changeset = program.command('changeset').description('Knowledge changesets');
    changeset
      .command('list')
      .description('List changesets')
      .option('--status <status>', `Only one status: ${LIST_STATUSES.join(', ')}`)
      .action(async (opts: ListOptions) => {
        await cmdList(ctx, opts);
      });
    changeset
      .command('show')
      .description('Show one changeset')
      .argument('<id>', 'Changeset id')
      .action(async (id: string) => {
        await cmdShow(ctx, id);
      });
    changeset
      .command('gate')
      .description('Run the regression gate; exits non-zero when it blocks')
      .argument('<id>', 'Changeset id')
      .action(async (id: string) => {
        await cmdGate(ctx, id);
      });
    changeset
      .command('publish')
      .description('Publish one changeset')
      .argument('<id>', 'Changeset id')
      .option(
        '--override-reason <text>',
        'Publish past a quality block, with this reason (needs approval)',
      )
      .option('--approval <id>', 'Approval issued in the console')
      .action(async (id: string, opts: PublishOptions) => {
        await cmdPublish(ctx, id, opts);
      });
    changeset
      .command('revert')
      .description('Revert one published changeset')
      .argument('<id>', 'Changeset id')
      .action(async (id: string) => {
        await cmdRevert(ctx, id);
      });
  },
};
