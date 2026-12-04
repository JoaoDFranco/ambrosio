// SPDX-License-Identifier: Apache-2.0
/** `dlq` commands: list and replay events that exhausted their retries. */

import {
  DlqListResponse,
  ReplayDlqItemResponse,
  ReplaySignalDlqResponse,
  SignalDlqListResponse,
  compileValidator,
} from '@ambrosio/schemas';
import type { Command } from 'commander';

import type { CliContext, CommandModule } from '../context.js';
import { renderTable } from '../output.js';

import { throwOnErr } from './infra-shared.js';
import { nextPageHint, pickChoice, requireUuid } from './platform-support.js';

const KINDS = ['ingest', 'signal'] as const;

const ingestListValidator = compileValidator(DlqListResponse);
const signalListValidator = compileValidator(SignalDlqListResponse);
const ingestReplayValidator = compileValidator(ReplayDlqItemResponse);
const signalReplayValidator = compileValidator(ReplaySignalDlqResponse);

type ListOptions = { readonly kind?: string; readonly cursor?: string };
type ReplayOptions = { readonly kind?: string };

async function cmdList(ctx: CliContext, opts: ListOptions): Promise<void> {
  const kind = pickChoice(KINDS, opts.kind, '--kind');
  const client = throwOnErr(await ctx.client());
  if (kind === 'ingest') {
    const listed = throwOnErr(
      await client.request('GET', '/ingest/dlq', {
        query: { cursor: opts.cursor },
        schema: ingestListValidator,
      }),
    );
    ctx.output.success(
      listed,
      () =>
        renderTable(
          listed.items.map((item) => ({
            id: item.id,
            stage: item.stage,
            attempts: String(item.attempts),
            failed: item.failedAt,
            error: item.error,
          })),
          [
            { header: 'Item', key: 'id' },
            { header: 'Stage', key: 'stage' },
            { header: 'Attempts', key: 'attempts' },
            { header: 'Failed at', key: 'failed' },
            { header: 'Error', key: 'error' },
          ],
          { useColor: ctx.output.useColor },
        ) + nextPageHint(listed.nextCursor),
    );
    return;
  }
  const listed = throwOnErr(
    await client.request('GET', '/signals/dlq', {
      query: { cursor: opts.cursor },
      schema: signalListValidator,
    }),
  );
  ctx.output.success(
    listed,
    () =>
      renderTable(
        listed.items.map((item) => ({
          id: item.id,
          connector: item.connectorId,
          attempts: String(item.attempts),
          failed: item.lastFailedAt,
          error: item.lastError,
        })),
        [
          { header: 'Item', key: 'id' },
          { header: 'Connector', key: 'connector' },
          { header: 'Attempts', key: 'attempts' },
          { header: 'Last failed at', key: 'failed' },
          { header: 'Error', key: 'error' },
        ],
        { useColor: ctx.output.useColor },
      ) + nextPageHint(listed.nextCursor),
  );
}

async function cmdReplay(ctx: CliContext, rawId: string, opts: ReplayOptions): Promise<void> {
  const kind = pickChoice(KINDS, opts.kind, '--kind');
  const client = throwOnErr(await ctx.client());
  if (kind === 'ingest') {
    const id = requireUuid(rawId, 'The item');
    const replayed = throwOnErr(
      await client.request('POST', '/ingest/dlq/{id}/replay', {
        params: { id },
        schema: ingestReplayValidator,
      }),
    );
    ctx.output.success(replayed, () => `requeued ${replayed.id} as ${replayed.requeuedId}`);
    return;
  }
  const id = rawId.trim();
  const replayed = throwOnErr(
    await client.request('POST', '/signals/dlq/{id}/replay', {
      params: { id },
      body: {},
      schema: signalReplayValidator,
    }),
  );
  ctx.output.success(
    replayed,
    () =>
      `${replayed.requeued ? 'requeued' : 'not requeued'} ${replayed.id} at ${replayed.replayedAt}`,
  );
}

export const dlqCommand: CommandModule = {
  name: 'dlq',
  register(program: Command, ctx: CliContext): void {
    const dlq = program.command('dlq').description('Dead-letter queues');
    dlq
      .command('list')
      .description('List failed items')
      .requiredOption('--kind <kind>', `Queue: ${KINDS.join(', ')}`)
      .option('--cursor <cursor>', 'Continue from the cursor of a previous page')
      .action(async (opts: ListOptions) => {
        await cmdList(ctx, opts);
      });
    dlq
      .command('replay')
      .description('Put a failed item back on its queue')
      .argument('<id>', 'Item id')
      .requiredOption('--kind <kind>', `Queue: ${KINDS.join(', ')}`)
      .action(async (id: string, opts: ReplayOptions) => {
        await cmdReplay(ctx, id, opts);
      });
  },
};
