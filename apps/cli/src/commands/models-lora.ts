// SPDX-License-Identifier: Apache-2.0
/**
 * `models lora` commands: register and compare behaviour adapters. The server accepts only the
 * allowed jobs and refuses anything else; its errors are printed unchanged.
 */

import { createHash } from 'node:crypto';

import {
  LORA_ALLOWED_JOBS,
  LoraAdapterListResponse,
  LoraAdapterManifestSchema,
  LoraBakeoffResponse,
  compileValidator,
} from '@ambrosio/schemas';
import type { Command } from 'commander';

import type { CliContext } from '../context.js';
import { renderTable } from '../output.js';

import { throwOnErr } from './infra-shared.js';
import {
  describeRecord,
  nextPageHint,
  pickChoice,
  readInputBytes,
  requireText,
} from './platform-support.js';

const listValidator = compileValidator(LoraAdapterListResponse);
const manifestValidator = compileValidator(LoraAdapterManifestSchema);
const bakeoffValidator = compileValidator(LoraBakeoffResponse);

type ListOptions = { readonly cursor?: string };
type RegisterOptions = {
  readonly base?: string;
  readonly job?: string;
  readonly file?: string;
  readonly license?: string;
  readonly cutoff?: string;
  readonly provenanceHash?: string;
};
type BakeoffOptions = { readonly baseProfile?: string };

async function cmdList(ctx: CliContext, opts: ListOptions): Promise<void> {
  const client = throwOnErr(await ctx.client());
  const listed = throwOnErr(
    await client.request('GET', '/models/lora', {
      query: { cursor: opts.cursor },
      schema: listValidator,
    }),
  );
  ctx.output.success(
    listed,
    () =>
      renderTable(
        listed.items.map((adapter) => ({
          id: adapter.id,
          base: adapter.baseModelId,
          job: adapter.permittedJob,
          license: adapter.osiLicense,
          registered: adapter.registeredAt,
        })),
        [
          { header: 'Adapter', key: 'id' },
          { header: 'Base model', key: 'base' },
          { header: 'Job', key: 'job' },
          { header: 'License', key: 'license' },
          { header: 'Registered', key: 'registered' },
        ],
        { useColor: ctx.output.useColor },
      ) + nextPageHint(listed.nextCursor),
  );
}

async function cmdRegister(ctx: CliContext, opts: RegisterOptions): Promise<void> {
  const permittedJob = pickChoice(LORA_ALLOWED_JOBS, opts.job, '--job');
  const bytes = await readInputBytes(requireText(opts.file, '--file'), 'the adapter file');
  const body = {
    baseModelId: requireText(opts.base, '--base'),
    permittedJob,
    corpusKind: 'behaviour',
    osiLicense: requireText(opts.license, '--license'),
    adapterSha256: `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
    trainingSplitCutoffAt: requireText(opts.cutoff, '--cutoff'),
    provenanceHash: requireText(opts.provenanceHash, '--provenance-hash'),
  };
  const client = throwOnErr(await ctx.client());
  const manifest = throwOnErr(
    await client.request('POST', '/models/lora', { body, schema: manifestValidator }),
  );
  ctx.output.success(
    manifest,
    () =>
      `registered adapter ${manifest.id} for ${manifest.permittedJob} on ${manifest.baseModelId}`,
  );
}

async function cmdBakeoff(ctx: CliContext, id: string, opts: BakeoffOptions): Promise<void> {
  const client = throwOnErr(await ctx.client());
  const result = throwOnErr(
    await client.request('POST', '/models/lora/{id}/bakeoff', {
      params: { id: requireText(id, '<id>') },
      body: { baseProfileId: requireText(opts.baseProfile, '--base-profile') },
      schema: bakeoffValidator,
    }),
  );
  ctx.output.success(result, () =>
    [
      `adapter ${result.adapterId}: ${result.adaptedBeatsBase ? 'beats' : 'does not beat'} its base`,
      `base: ${describeRecord(result.base)}`,
      `adapted: ${describeRecord(result.adapted)}`,
    ].join('\n'),
  );
}

export function registerLoraSubcommands(models: Command, ctx: CliContext): void {
  const lora = models.command('lora').description('Behaviour adapters');
  lora
    .command('list')
    .description('List registered adapters')
    .option('--cursor <cursor>', 'Continue from the cursor of a previous page')
    .action(async (opts: ListOptions) => {
      await cmdList(ctx, opts);
    });
  lora
    .command('register')
    .description('Register an adapter file')
    .requiredOption('--base <model>', 'Base model id')
    .requiredOption('--job <job>', `Job: ${LORA_ALLOWED_JOBS.join(', ')}`)
    .requiredOption('--file <path>', 'Adapter file; its digest is computed here')
    .requiredOption('--license <id>', 'Open-source license of the adapter')
    .requiredOption('--cutoff <time>', 'End of the training split as an ISO time')
    .requiredOption('--provenance-hash <hash>', 'Provenance hash as sha256:<hex>')
    .action(async (opts: RegisterOptions) => {
      await cmdRegister(ctx, opts);
    });
  lora
    .command('bakeoff')
    .description('Compare an adapter with its base profile')
    .argument('<id>', 'Adapter id')
    .requiredOption('--base-profile <id>', 'Base model profile to compare against')
    .action(async (id: string, opts: BakeoffOptions) => {
      await cmdBakeoff(ctx, id, opts);
    });
}
