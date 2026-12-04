// SPDX-License-Identifier: Apache-2.0
/** `pack` commands: lint the installed packs or a pack folder. */

import path from 'node:path';

import { appError } from '@ambrosio/kernel';
import { PackLintResponse, compileValidator } from '@ambrosio/schemas';
import type { Command } from 'commander';

import type { CliContext, CommandModule } from '../context.js';
import { renderTable } from '../output.js';
import { CliExecutionError } from '../program.js';

import { throwOnErr } from './infra-shared.js';

const lintValidator = compileValidator(PackLintResponse);

async function cmdPackLint(ctx: CliContext, target: string | undefined): Promise<void> {
  const client = throwOnErr(await ctx.client());
  const linted = throwOnErr(
    await client.request('GET', '/packs/lint', {
      query: { path: target === undefined ? undefined : path.resolve(target) },
      schema: lintValidator,
    }),
  );
  const errors = linted.issues.filter((issue) => issue.severity === 'error');
  ctx.output.success(linted, () =>
    linted.issues.length === 0
      ? 'no lint issues'
      : renderTable(
          linted.issues.map((issue) => ({
            severity: issue.severity,
            rule: issue.rule,
            path: issue.path,
            message: issue.message,
          })),
          [
            { header: 'Severity', key: 'severity' },
            { header: 'Rule', key: 'rule' },
            { header: 'Path', key: 'path' },
            { header: 'Message', key: 'message' },
          ],
          { useColor: ctx.output.useColor },
        ),
  );
  if (errors.length > 0 || !linted.ok) {
    throw new CliExecutionError(
      appError('validation_failed', `Pack lint found ${errors.length} error-level issue(s)`, {
        errors: errors.length,
      }),
    );
  }
}

export const packCommand: CommandModule = {
  name: 'pack',
  register(program: Command, ctx: CliContext): void {
    const pack = program.command('pack').description('Packs');
    pack
      .command('lint')
      .description('Lint packs; exits non-zero on any error-level issue')
      .argument('[path]', 'Pack folder to lint')
      .action(async (target: string | undefined) => {
        await cmdPackLint(ctx, target);
      });
  },
};
