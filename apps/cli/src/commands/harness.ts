// SPDX-License-Identifier: Apache-2.0
/**
 * `harness` commands: discover installed agent harnesses and preview their artifacts. Import is a
 * preview only; nothing is written to the workspace.
 */

import {
  HARNESS_KINDS,
  HarnessArtifactBundleSchema,
  HarnessDiscoveryResponse,
  compileValidator,
} from '@ambrosio/schemas';
import type { Command } from 'commander';

import type { CliContext, CommandModule } from '../context.js';
import { renderTable } from '../output.js';

import { throwOnErr } from './infra-shared.js';
import { pickChoice, requireText } from './platform-support.js';

const discoveryValidator = compileValidator(HarnessDiscoveryResponse);
const bundleValidator = compileValidator(HarnessArtifactBundleSchema);

type ImportOptions = { readonly from?: string };

function yesNo(value: boolean): string {
  return value ? 'yes' : 'no';
}

function renderDiscovery(ctx: CliContext, discovery: HarnessDiscoveryResponse): string {
  return renderTable(
    discovery.items.map((item) => ({
      harness: item.kind,
      found: yesNo(item.binaryFound),
      version: item.version ?? '',
      compatible: yesNo(item.versionCompatible),
      auth: yesNo(item.authReady),
    })),
    [
      { header: 'Harness', key: 'harness' },
      { header: 'Installed', key: 'found' },
      { header: 'Version', key: 'version' },
      { header: 'Compatible', key: 'compatible' },
      { header: 'Signed in', key: 'auth' },
    ],
    { useColor: ctx.output.useColor },
  );
}

async function cmdList(ctx: CliContext): Promise<void> {
  const client = throwOnErr(await ctx.client());
  const discovery = throwOnErr(
    await client.request('GET', '/harnesses', { schema: discoveryValidator }),
  );
  ctx.output.success(discovery, () => renderDiscovery(ctx, discovery));
}

async function cmdProbe(ctx: CliContext): Promise<void> {
  const client = throwOnErr(await ctx.client());
  const discovery = throwOnErr(
    await client.request('POST', '/harnesses/probe', { schema: discoveryValidator }),
  );
  ctx.output.success(discovery, () => renderDiscovery(ctx, discovery));
}

async function cmdImport(ctx: CliContext, target: string, opts: ImportOptions): Promise<void> {
  const from = pickChoice(HARNESS_KINDS, opts.from, '--from');
  const client = throwOnErr(await ctx.client());
  const bundle = throwOnErr(
    await client.request('POST', '/harnesses/import', {
      body: { from, path: requireText(target, '<path>') },
      schema: bundleValidator,
    }),
  );
  ctx.output.success(
    bundle,
    () =>
      `preview of ${bundle.artifacts.length} artifacts (${bundle.bundleSha256}); nothing was written`,
  );
}

export const harnessCommand: CommandModule = {
  name: 'harness',
  register(program: Command, ctx: CliContext): void {
    const harness = program.command('harness').description('Installed agent harnesses');
    harness
      .command('list')
      .description('List the known harnesses and their last probe')
      .action(async () => {
        await cmdList(ctx);
      });
    harness
      .command('probe')
      .description('Probe the installed harnesses now')
      .action(async () => {
        await cmdProbe(ctx);
      });
    harness
      .command('import')
      .description('Preview the artifacts of a harness; nothing is written')
      .argument('<path>', 'Path inside the repository, relative to its root')
      .requiredOption('--from <harness>', `Harness: ${HARNESS_KINDS.join(', ')}`)
      .action(async (target: string, opts: ImportOptions) => {
        await cmdImport(ctx, target, opts);
      });
  },
};
