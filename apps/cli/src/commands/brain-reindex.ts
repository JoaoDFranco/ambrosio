// SPDX-License-Identifier: Apache-2.0
/** `brain indexes`, `brain reindex` and `brain reindex rollback`: vector index management. */

import {
  BrainIndexListResponse,
  BrainIndexSchema,
  QUANTISATIONS,
  ReindexBrainResponse,
  compileValidator,
} from '@ambrosio/schemas';
import type { Command } from 'commander';

import type { CliContext } from '../context.js';
import { renderTable } from '../output.js';

import { throwOnErr } from './infra-shared.js';
import { describeRecord, pickChoice, requireUuid } from './platform-support.js';

const DEFAULT_QUANTISATION = 'halfvec';

const indexListValidator = compileValidator(BrainIndexListResponse);
const indexValidator = compileValidator(BrainIndexSchema);
const reindexValidator = compileValidator(ReindexBrainResponse);

type ReindexOptions = { readonly quantisation?: string };

async function cmdIndexes(ctx: CliContext): Promise<void> {
  const client = throwOnErr(await ctx.client());
  const listed = throwOnErr(
    await client.request('GET', '/brain/indexes', { schema: indexListValidator }),
  );
  ctx.output.success(listed, () =>
    renderTable(
      listed.items.map((index) => ({
        id: index.id,
        brain: index.brainKey,
        mount: index.mountKind,
        quantisation: index.quantisation,
        status: index.status,
      })),
      [
        { header: 'Index', key: 'id' },
        { header: 'Brain', key: 'brain' },
        { header: 'Mount', key: 'mount' },
        { header: 'Quantisation', key: 'quantisation' },
        { header: 'Status', key: 'status' },
      ],
      { useColor: ctx.output.useColor },
    ),
  );
}

async function cmdReindex(ctx: CliContext, opts: ReindexOptions): Promise<void> {
  const quantisation = pickChoice(
    QUANTISATIONS,
    opts.quantisation ?? DEFAULT_QUANTISATION,
    '--quantisation',
  );
  const client = throwOnErr(await ctx.client());
  const result = throwOnErr(
    await client.request('POST', '/brain/indexes/reindex', {
      body: { quantisation },
      schema: reindexValidator,
    }),
  );
  ctx.output.success(result, () => describeRecord(result));
}

async function cmdRollback(ctx: CliContext, rawId: string): Promise<void> {
  const id = requireUuid(rawId, 'The index');
  const client = throwOnErr(await ctx.client());
  const index = throwOnErr(
    await client.request('POST', '/brain/indexes/{id}/rollback', {
      params: { id },
      schema: indexValidator,
    }),
  );
  ctx.output.success(index, () => `index ${index.id} is ${index.status} (${index.quantisation})`);
}

export function registerReindexSubcommands(brain: Command, ctx: CliContext): void {
  brain
    .command('indexes')
    .description('List the vector indexes')
    .action(async () => {
      await cmdIndexes(ctx);
    });

  const reindex = brain
    .command('reindex')
    .description('Build a shadow index and swap it in only when its evaluation passes')
    .option('--quantisation <mode>', `Quantisation: ${QUANTISATIONS.join(', ')}`)
    .action(async (opts: ReindexOptions) => {
      await cmdReindex(ctx, opts);
    });
  reindex
    .command('rollback')
    .description('Roll back to the previous index')
    .argument('<id>', 'Index id')
    .action(async (id: string) => {
      await cmdRollback(ctx, id);
    });
}
