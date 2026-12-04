// SPDX-License-Identifier: Apache-2.0
/** `work` commands: bring existing tickets into the workspace as work items. */

import { appError } from '@ambrosio/kernel';
import {
  ImportWorkItemsResponse,
  compileValidator,
  type ImportWorkItemsRequest,
} from '@ambrosio/schemas';
import type { Command } from 'commander';

import type { CliContext, CommandModule } from '../context.js';
import { renderTable } from '../output.js';
import { CliExecutionError } from '../program.js';

import { throwOnErr } from './infra-shared.js';

const QUERY_TEXT_MAX = 200;
const URL_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;

const importValidator = compileValidator(ImportWorkItemsResponse);

type ImportOptions = {
  readonly query?: string;
  readonly parent?: string;
};

function invalid(message: string, details?: Record<string, unknown>): never {
  throw new CliExecutionError(appError('validation_failed', message, details));
}

/** Builds the import request from exactly one selector; anything else is refused before a request. */
function importRequest(reference: string | undefined, opts: ImportOptions): ImportWorkItemsRequest {
  const selectors = [reference, opts.query, opts.parent].filter((value) => value !== undefined);
  if (selectors.length !== 1) {
    return invalid('Give exactly one of a ticket key or URL, --query or --parent');
  }
  if (opts.query !== undefined) {
    const text = opts.query.trim();
    if (text.length === 0 || text.length > QUERY_TEXT_MAX) {
      return invalid(`--query must be 1 to ${QUERY_TEXT_MAX} characters`);
    }
    return { query: { text } };
  }
  if (opts.parent !== undefined) {
    const parent = opts.parent.trim();
    if (parent.length === 0) {
      return invalid('--parent needs a ticket key');
    }
    return { parent };
  }
  const ref = (reference ?? '').trim();
  if (ref.length === 0) {
    return invalid('The ticket key or URL must not be empty');
  }
  if (URL_SCHEME.test(ref)) {
    if (!ref.toLowerCase().startsWith('https://')) {
      return invalid('Ticket URLs must use https', { url: ref });
    }
    return { urls: [ref] };
  }
  return { keys: [ref] };
}

async function cmdWorkImport(
  ctx: CliContext,
  reference: string | undefined,
  opts: ImportOptions,
): Promise<void> {
  const body = importRequest(reference, opts);
  const client = throwOnErr(await ctx.client());
  const imported = throwOnErr(
    await client.request('POST', '/work-items/import', { body, schema: importValidator }),
  );
  ctx.output.success(imported, () =>
    renderTable(
      imported.items.map((row) => ({
        id: row.item.id,
        ticket: row.item.ticketKey ?? '',
        disposition: row.disposition,
        status: row.item.status,
        title: row.item.title,
      })),
      [
        { header: 'Work item', key: 'id' },
        { header: 'Ticket', key: 'ticket' },
        { header: 'Result', key: 'disposition' },
        { header: 'Status', key: 'status' },
        { header: 'Title', key: 'title' },
      ],
      { useColor: ctx.output.useColor },
    ),
  );
}

export const workCommands: CommandModule = {
  name: 'work',
  register(program: Command, ctx: CliContext): void {
    const work = program.command('work').description('Work items');
    work
      .command('import')
      .description('Import tickets as work items')
      .argument('[reference]', 'Ticket key or https URL')
      .option('--query <text>', 'Import the tickets that match this text')
      .option('--parent <key>', 'Import the children of this ticket')
      .action(async (reference: string | undefined, opts: ImportOptions) => {
        await cmdWorkImport(ctx, reference, opts);
      });
  },
};
