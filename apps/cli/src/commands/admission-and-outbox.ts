// SPDX-License-Identifier: Apache-2.0
/** `admission` commands: read admission decisions and manage the team outbox. */

import {
  ADMISSION_HORIZONS,
  AdmissionDecisionListResponse,
  AdmissionDecisionSchema,
  TeamOutboxItemSchema,
  TeamOutboxListResponse,
  compileValidator,
} from '@ambrosio/schemas';
import type { Command } from 'commander';

import type { CliContext, CommandModule } from '../context.js';
import { renderTable } from '../output.js';

import { throwOnErr } from './infra-shared.js';
import { describeRecord, nextPageHint, pickChoice, requireUuid } from './platform-support.js';

const listValidator = compileValidator(AdmissionDecisionListResponse);
const decisionValidator = compileValidator(AdmissionDecisionSchema);
const outboxValidator = compileValidator(TeamOutboxListResponse);
const itemValidator = compileValidator(TeamOutboxItemSchema);

type ListOptions = { readonly horizon?: string; readonly cursor?: string };
type OutboxOptions = { readonly cursor?: string };

async function cmdList(ctx: CliContext, opts: ListOptions): Promise<void> {
  const horizon =
    opts.horizon === undefined
      ? undefined
      : pickChoice(ADMISSION_HORIZONS, opts.horizon, '--horizon');
  const client = throwOnErr(await ctx.client());
  const listed = throwOnErr(
    await client.request('GET', '/admission/decisions', {
      query: { horizon, cursor: opts.cursor },
      schema: listValidator,
    }),
  );
  ctx.output.success(
    listed,
    () =>
      renderTable(
        listed.items.map((decision) => ({
          id: decision.id,
          horizon: decision.horizon,
          scope: decision.scope,
          admitted: decision.admitted ? 'yes' : 'no',
          stage: decision.blockingStage === null ? '' : String(decision.blockingStage),
          decided: decision.decidedAt,
        })),
        [
          { header: 'Decision', key: 'id' },
          { header: 'Horizon', key: 'horizon' },
          { header: 'Scope', key: 'scope' },
          { header: 'Admitted', key: 'admitted' },
          { header: 'Blocked at stage', key: 'stage' },
          { header: 'Decided', key: 'decided' },
        ],
        { useColor: ctx.output.useColor },
      ) + nextPageHint(listed.nextCursor),
  );
}

async function cmdShow(ctx: CliContext, rawId: string): Promise<void> {
  const id = requireUuid(rawId, 'The decision');
  const client = throwOnErr(await ctx.client());
  const decision = throwOnErr(
    await client.request('GET', '/admission/decisions/{id}', {
      params: { id },
      schema: decisionValidator,
    }),
  );
  ctx.output.success(decision, () => describeRecord(decision));
}

async function cmdOutbox(ctx: CliContext, opts: OutboxOptions): Promise<void> {
  const client = throwOnErr(await ctx.client());
  const listed = throwOnErr(
    await client.request('GET', '/team-outbox', {
      query: { cursor: opts.cursor },
      schema: outboxValidator,
    }),
  );
  ctx.output.success(
    listed,
    () =>
      renderTable(
        listed.items.map((item) => ({
          id: item.id,
          scope: item.scope,
          unit: item.unitKey,
          status: item.status,
        })),
        [
          { header: 'Item', key: 'id' },
          { header: 'Scope', key: 'scope' },
          { header: 'Unit', key: 'unit' },
          { header: 'Status', key: 'status' },
        ],
        { useColor: ctx.output.useColor },
      ) + nextPageHint(listed.nextCursor),
  );
}

async function cmdWithdraw(ctx: CliContext, rawId: string): Promise<void> {
  const id = requireUuid(rawId, 'The outbox item');
  const client = throwOnErr(await ctx.client());
  const item = throwOnErr(
    await client.request('POST', '/team-outbox/{id}/withdraw', {
      params: { id },
      body: {},
      schema: itemValidator,
    }),
  );
  ctx.output.success(item, () => `outbox item ${item.id} is ${item.status}`);
}

export const admissionCommand: CommandModule = {
  name: 'admission',
  register(program: Command, ctx: CliContext): void {
    const admission = program
      .command('admission')
      .description('Admission decisions and team outbox');
    admission
      .command('list')
      .description('List admission decisions')
      .option('--horizon <horizon>', `Horizon: ${ADMISSION_HORIZONS.join(', ')}`)
      .option('--cursor <cursor>', 'Continue from the cursor of a previous page')
      .action(async (opts: ListOptions) => {
        await cmdList(ctx, opts);
      });
    admission
      .command('show')
      .description('Show one admission decision')
      .argument('<id>', 'Decision id')
      .action(async (id: string) => {
        await cmdShow(ctx, id);
      });
    admission
      .command('outbox')
      .description('List items waiting in the team outbox')
      .option('--cursor <cursor>', 'Continue from the cursor of a previous page')
      .action(async (opts: OutboxOptions) => {
        await cmdOutbox(ctx, opts);
      });
    admission
      .command('withdraw')
      .description('Withdraw an item from the team outbox')
      .argument('<id>', 'Outbox item id')
      .action(async (id: string) => {
        await cmdWithdraw(ctx, id);
      });
  },
};
