// SPDX-License-Identifier: Apache-2.0
/**
 * `models list`, `models probe-local` and `models cascade-preview`: the local model catalogue, a
 * loopback runtime probe and the tier cascade a project would use. The probe reports what the
 * server measured on the loopback address.
 */

import {
  CascadePreviewResponse,
  HARDWARE_TIERS,
  LOCAL_RUNTIMES,
  LocalModelCatalogueResponse,
  ProbeLocalRuntimeResponse,
  ProjectSlugSchema,
  compileValidator,
  validate,
} from '@ambrosio/schemas';
import type { Command } from 'commander';

import type { CliContext } from '../context.js';
import { renderTable } from '../output.js';

import { throwOnErr } from './infra-shared.js';
import {
  describeRecord,
  invalid,
  parseWholeNumber,
  pickChoice,
  requireText,
} from './platform-support.js';

const DEFAULT_PROBE_HOST = '127.0.0.1';
const LOOPBACK_HOST = /^(127(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}|::1)$/;

const catalogueValidator = compileValidator(LocalModelCatalogueResponse);
const probeValidator = compileValidator(ProbeLocalRuntimeResponse);
const cascadeValidator = compileValidator(CascadePreviewResponse);

type ListOptions = { readonly tier?: string };
type ProbeOptions = { readonly runtime?: string; readonly host?: string; readonly port?: string };
type CascadeOptions = { readonly project?: string };

async function cmdList(ctx: CliContext, opts: ListOptions): Promise<void> {
  const hardwareTier =
    opts.tier === undefined ? undefined : pickChoice(HARDWARE_TIERS, opts.tier, '--tier');
  const client = throwOnErr(await ctx.client());
  const catalogue = throwOnErr(
    await client.request('GET', '/models/local', {
      query: { hardwareTier },
      schema: catalogueValidator,
    }),
  );
  ctx.output.success(catalogue, () =>
    renderTable(
      catalogue.items.map((profile) => ({
        id: profile.id,
        model: profile.modelId,
        runtime: profile.runtime,
        license: profile.license,
        approved: profile.licenseApproved ? 'yes' : 'no',
        quantisation: profile.quantization,
      })),
      [
        { header: 'Profile', key: 'id' },
        { header: 'Model', key: 'model' },
        { header: 'Runtime', key: 'runtime' },
        { header: 'License', key: 'license' },
        { header: 'Approved', key: 'approved' },
        { header: 'Quantisation', key: 'quantisation' },
      ],
      { useColor: ctx.output.useColor },
    ),
  );
}

async function cmdProbe(ctx: CliContext, opts: ProbeOptions): Promise<void> {
  const runtime = pickChoice(LOCAL_RUNTIMES, opts.runtime, '--runtime');
  const host = opts.host ?? DEFAULT_PROBE_HOST;
  if (!LOOPBACK_HOST.test(host)) {
    invalid('--host must be a loopback address such as 127.0.0.1 or ::1', { host });
  }
  const port = parseWholeNumber(requireText(opts.port, '--port'), '--port', 1, 65535);
  const client = throwOnErr(await ctx.client());
  const result = throwOnErr(
    await client.request('POST', '/models/local/probe', {
      body: { runtime, host, port },
      schema: probeValidator,
    }),
  );
  ctx.output.success(result, () => describeRecord(result));
}

async function cmdCascade(ctx: CliContext, opts: CascadeOptions): Promise<void> {
  const slug = requireText(opts.project, '--project');
  if (!validate(ProjectSlugSchema, slug).ok) {
    invalid('--project must be a project slug', { slug });
  }
  const client = throwOnErr(await ctx.client());
  const preview = throwOnErr(
    await client.request('POST', '/models/local/cascade-preview', {
      body: { projectSlug: slug },
      schema: cascadeValidator,
    }),
  );
  ctx.output.success(
    preview,
    () =>
      `${preview.projectSlug}: ${preview.sidecarOrAirgap ? 'sidecar or air-gapped' : 'open'}; tiers ${preview.tiers.join(' > ') || 'none'}`,
  );
}

export function registerLocalModelsSubcommands(models: Command, ctx: CliContext): void {
  models
    .command('list')
    .description('List the local model catalogue')
    .option('--tier <tier>', `Hardware tier: ${HARDWARE_TIERS.join(', ')}`)
    .action(async (opts: ListOptions) => {
      await cmdList(ctx, opts);
    });
  models
    .command('probe-local')
    .description('Probe a local model runtime on a loopback address')
    .requiredOption('--runtime <runtime>', `Runtime: ${LOCAL_RUNTIMES.join(', ')}`)
    .option('--host <address>', `Loopback address (default ${DEFAULT_PROBE_HOST})`)
    .requiredOption('--port <port>', 'Runtime port')
    .action(async (opts: ProbeOptions) => {
      await cmdProbe(ctx, opts);
    });
  models
    .command('cascade-preview')
    .description('Preview the model tiers a project would use')
    .requiredOption('--project <slug>', 'Project slug')
    .action(async (opts: CascadeOptions) => {
      await cmdCascade(ctx, opts);
    });
}
