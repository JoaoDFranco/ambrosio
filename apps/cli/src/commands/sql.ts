// SPDX-License-Identifier: Apache-2.0
/**
 * `sql` command: turn a question into a validated SQL statement.
 *
 * The statement is shown and never executed from the command line; running it stays in the
 * console behind its approval.
 */

import { appError } from '@ambrosio/kernel';
import { SqlQueryResponse, compileValidator } from '@ambrosio/schemas';
import type { Command } from 'commander';

import type { CliContext, CommandModule } from '../context.js';
import { CliExecutionError } from '../program.js';

import { throwOnErr } from './infra-shared.js';

const QUESTION_MAX = 2_000;

const queryValidator = compileValidator(SqlQueryResponse);

async function cmdSql(ctx: CliContext, question: string): Promise<void> {
  const text = question.trim();
  if (text.length === 0 || text.length > QUESTION_MAX) {
    throw new CliExecutionError(
      appError('validation_failed', `The question must be 1 to ${QUESTION_MAX} characters`),
    );
  }
  const client = throwOnErr(await ctx.client());
  const query = throwOnErr(
    await client.request('POST', '/sql/questions', {
      body: { question: text },
      schema: queryValidator,
    }),
  );
  ctx.output.success(query, () =>
    [
      query.sql,
      '',
      `target:     ${query.target}`,
      `dialect:    ${query.dialect}`,
      `validation: ${query.validation}`,
      'The statement was not executed.',
    ].join('\n'),
  );
}

export const sqlCommand: CommandModule = {
  name: 'sql',
  register(program: Command, ctx: CliContext): void {
    program
      .command('sql')
      .description('Draft a validated SQL statement from a question; it is never executed here')
      .argument('<question>', 'The question to answer with SQL')
      .action(async (question: string) => {
        await cmdSql(ctx, question);
      });
  },
};
