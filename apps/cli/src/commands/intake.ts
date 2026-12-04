// SPDX-License-Identifier: Apache-2.0
/** `intake` command: start the read-only intake of a work item. */

import { appError } from '@ambrosio/kernel';
import { IntakeRunResponse, UuidSchema, compileValidator, validate } from '@ambrosio/schemas';
import { Option, type Command } from 'commander';

import type { CliContext, CommandModule } from '../context.js';
import { CliExecutionError } from '../program.js';

import { throwOnErr } from './infra-shared.js';

/** Depths that can be requested from the command line; the baseline depth is not one of them. */
const REQUESTABLE_DEPTHS = ['standard', 'deep'] as const;

type RequestableDepth = (typeof REQUESTABLE_DEPTHS)[number];

const intakeValidator = compileValidator(IntakeRunResponse);

async function cmdIntake(
  ctx: CliContext,
  rawWorkItem: string,
  opts: { readonly depth?: RequestableDepth },
): Promise<void> {
  const workItem = validate(UuidSchema, rawWorkItem);
  if (!workItem.ok) {
    throw new CliExecutionError(
      appError('validation_failed', 'The work item must be given by its id'),
    );
  }
  const client = throwOnErr(await ctx.client());
  const run = throwOnErr(
    await client.request('POST', '/work-items/{id}/intake', {
      params: { id: workItem.value },
      body: opts.depth === undefined ? {} : { depth: opts.depth },
      schema: intakeValidator,
    }),
  );
  const blocking = run.questions.filter((question) => question.blocking).length;
  ctx.output.success(
    run,
    () =>
      `intake ${run.id}: ${run.depth} depth, ${run.questions.length} question${run.questions.length === 1 ? '' : 's'} (${blocking} blocking)`,
  );
}

export const intakeCommands: CommandModule = {
  name: 'intake',
  register(program: Command, ctx: CliContext): void {
    program
      .command('intake')
      .description('Start the intake of a work item')
      .argument('<work-item>', 'Work item id')
      .addOption(new Option('--depth <depth>', 'How deep to look').choices(REQUESTABLE_DEPTHS))
      .action(async (workItem: string, opts: { depth?: RequestableDepth }) => {
        await cmdIntake(ctx, workItem, opts);
      });
  },
};
