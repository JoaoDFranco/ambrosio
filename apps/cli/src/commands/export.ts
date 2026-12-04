// SPDX-License-Identifier: Apache-2.0
/**
 * `export` command. `export <kind> <path>` is the default subcommand; `prov-o` is a reserved
 * kind handled by its own subcommand. Exporting confidential material needs an approval.
 */

import path from 'node:path';

import { appError } from '@ambrosio/kernel';
import { ExportResponse, compileValidator } from '@ambrosio/schemas';
import type { Command } from 'commander';

import type { CliContext, CommandModule } from '../context.js';
import { CliExecutionError } from '../program.js';

import { requestApproval } from './approval-flow.js';
import { registerProvOSubcommand } from './export-prov-o.js';
import { throwOnErr } from './infra-shared.js';

export const EXPORT_RESERVED_KINDS = ['prov-o'] as const;
const CLASSIFICATION_SCOPES = ['internal', 'confidential'] as const;

const exportValidator = compileValidator(ExportResponse);

type ExportOptions = {
  readonly classificationScope?: string;
  readonly approval?: string;
};

function invalid(message: string, details?: Record<string, unknown>): never {
  throw new CliExecutionError(appError('validation_failed', message, details));
}

async function cmdExport(
  ctx: CliContext,
  kind: string,
  target: string,
  opts: ExportOptions,
): Promise<void> {
  const trimmed = kind.trim();
  if (trimmed.length === 0) {
    invalid('The export kind must not be empty');
  }
  if (EXPORT_RESERVED_KINDS.some((reserved) => reserved === trimmed)) {
    invalid(`"${trimmed}" is a reserved export kind; use the dedicated subcommand`);
  }
  if (target.trim().length === 0) {
    invalid('The export path must not be empty');
  }
  const scope = opts.classificationScope ?? 'internal';
  const chosenScope = CLASSIFICATION_SCOPES.find((value) => value === scope);
  if (chosenScope === undefined) {
    return invalid(`--classification-scope must be one of ${CLASSIFICATION_SCOPES.join(', ')}`, {
      scope,
    });
  }
  const filter = { path: path.resolve(target), classificationScope: chosenScope };
  const client = throwOnErr(await ctx.client());
  let approvalId: string | undefined;
  if (chosenScope === 'confidential') {
    const grant = throwOnErr(
      await requestApproval(ctx, {
        action: 'export.confidential',
        payload: { kind: trimmed, ...filter },
        binding: {},
        approvalId: opts.approval,
      }),
    );
    approvalId = grant.approvalId;
  }
  const created = throwOnErr(
    await client.request('POST', '/exports', {
      body: { kind: trimmed, filter, ...(approvalId === undefined ? {} : { approvalId }) },
      schema: exportValidator,
    }),
  );
  ctx.output.success(created, () => `export ${created.id} (${created.kind}) ${created.status}`);
}

export const exportCommand: CommandModule = {
  name: 'export',
  register(program: Command, ctx: CliContext): void {
    const exportGroup = program.command('export').description('Export workspace content');
    exportGroup
      .command('content', { isDefault: true, hidden: true })
      .description('Export one kind of content to a path')
      .argument('<kind>', 'What to export')
      .argument('<path>', 'Where to write the export')
      .option(
        '--classification-scope <scope>',
        `Highest classification included: ${CLASSIFICATION_SCOPES.join(', ')}`,
      )
      .option('--approval <id>', 'Approval issued in the console (confidential scope)')
      .action(async (kind: string, target: string, opts: ExportOptions) => {
        await cmdExport(ctx, kind, target, opts);
      });
    registerProvOSubcommand(exportGroup, ctx);
  },
};
