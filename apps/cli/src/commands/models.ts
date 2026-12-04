// SPDX-License-Identifier: Apache-2.0
/**
 * `models` group. This module owns the top-level group and the bake-off command; other model
 * subcommands attach to the same group through `modelsGroup` instead of registering a second
 * top-level command.
 */

import { appError, invariant } from '@ambrosio/kernel';
import { BakeoffResponse, MODEL_JOB_TYPES, compileValidator } from '@ambrosio/schemas';
import type { Command } from 'commander';

import type { CliContext, CommandModule } from '../context.js';
import { CliExecutionError } from '../program.js';

import { throwOnErr } from './infra-shared.js';
import { registerLocalModelsSubcommands } from './models-local.js';
import { registerLoraSubcommands } from './models-lora.js';

const MODELS_GROUP_NAME = 'models';

const bakeoffValidator = compileValidator(BakeoffResponse);

/** Returns the `models` group registered by `modelsCommand`; registering it first is required. */
export function modelsGroup(program: Command): Command {
  const group = program.commands.find((command) => command.name() === MODELS_GROUP_NAME);
  invariant(group !== undefined, 'the models group must be registered before it is extended');
  return group;
}

async function cmdBakeoff(ctx: CliContext, job: string): Promise<void> {
  const chosen = MODEL_JOB_TYPES.find((value) => value === job);
  if (chosen === undefined) {
    throw new CliExecutionError(
      appError('validation_failed', `The job must be one of ${MODEL_JOB_TYPES.join(', ')}`, {
        job,
      }),
    );
  }
  const client = throwOnErr(await ctx.client());
  const started = throwOnErr(
    await client.request('POST', '/models/bakeoffs', {
      body: { job: chosen },
      schema: bakeoffValidator,
    }),
  );
  ctx.output.success(
    started,
    () =>
      `bake-off ${started.id} for ${started.job}: ${started.status} (started ${started.startedAt})`,
  );
}

export const modelsCommand: CommandModule = {
  name: 'models',
  register(program: Command, ctx: CliContext): void {
    const models = program.command(MODELS_GROUP_NAME).description('Model profiles and bake-offs');
    models
      .command('bakeoff')
      .description('Compare model candidates for one job')
      .argument('<job>', `Job type: ${MODEL_JOB_TYPES.join(', ')}`)
      .action(async (job: string) => {
        await cmdBakeoff(ctx, job);
      });
    registerLocalModelsSubcommands(models, ctx);
    registerLoraSubcommands(models, ctx);
  },
};
