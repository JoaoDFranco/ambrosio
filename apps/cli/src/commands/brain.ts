// SPDX-License-Identifier: Apache-2.0
/** `brain` commands: search the knowledge units of the workspace. */

import { appError } from '@ambrosio/kernel';
import {
  PAGE_LIMIT_MAX,
  UnitListResponse,
  compileValidator,
  type KnowledgeUnit,
} from '@ambrosio/schemas';
import type { Command } from 'commander';

import type { CliContext, CommandModule } from '../context.js';
import { renderTable } from '../output.js';
import { CliExecutionError } from '../program.js';

import { registerFederationSubcommands } from './brain-federation.js';
import { registerReindexSubcommands } from './brain-reindex.js';
import { registerTransferSubcommands } from './brain-transfer.js';
import { throwOnErr } from './infra-shared.js';

const unitListValidator = compileValidator(UnitListResponse);

type SearchOptions = {
  readonly limit?: string;
  readonly cursor?: string;
};

/** A unit has no title field: use the title in its body, else the first line of its statement. */
function unitTitle(unit: KnowledgeUnit): string {
  const title = unit.body['title'];
  if (typeof title === 'string' && title.trim().length > 0) {
    return title.trim();
  }
  return unit.statement.split('\n', 1)[0]?.trim() ?? '';
}

async function cmdBrainSearch(ctx: CliContext, query: string, opts: SearchOptions): Promise<void> {
  const text = query.trim();
  if (text.length === 0) {
    throw new CliExecutionError(appError('validation_failed', 'The search text must not be empty'));
  }
  let limit: number | undefined;
  if (opts.limit !== undefined) {
    limit = Number(opts.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > PAGE_LIMIT_MAX) {
      throw new CliExecutionError(
        appError('validation_failed', `--limit must be a whole number from 1 to ${PAGE_LIMIT_MAX}`),
      );
    }
  }
  const client = throwOnErr(await ctx.client());
  const found = throwOnErr(
    await client.request('GET', '/units', {
      query: { q: text, limit, cursor: opts.cursor },
      schema: unitListValidator,
    }),
  );
  ctx.output.success(found, () => {
    const table = renderTable(
      found.items.map((unit) => ({
        unit: `${unit.key}@r${unit.rev}`,
        title: unitTitle(unit),
        flavour: unit.flavour,
        status: unit.status,
      })),
      [
        { header: 'Unit', key: 'unit' },
        { header: 'Title', key: 'title' },
        { header: 'Flavour', key: 'flavour' },
        { header: 'Status', key: 'status' },
      ],
      { useColor: ctx.output.useColor },
    );
    return found.nextCursor === null ? table : `${table}\nnext page: --cursor ${found.nextCursor}`;
  });
}

export const brainCommands: CommandModule = {
  name: 'brain',
  register(program: Command, ctx: CliContext): void {
    const brain = program.command('brain').description('Search the knowledge of the workspace');
    brain
      .command('search')
      .description('Search knowledge units by text')
      .argument('<query>', 'Text to search for')
      .option('--limit <n>', `Page size, up to ${PAGE_LIMIT_MAX}`)
      .option('--cursor <cursor>', 'Continue from the cursor of a previous page')
      .action(async (query: string, opts: SearchOptions) => {
        await cmdBrainSearch(ctx, query, opts);
      });
    registerFederationSubcommands(brain, ctx);
    registerTransferSubcommands(brain, ctx);
    registerReindexSubcommands(brain, ctx);
  },
};
