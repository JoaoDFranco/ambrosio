// SPDX-License-Identifier: Apache-2.0
/**
 * `package` commands (alias `pkg`): the agent package catalogue. Imports land quarantined, only a
 * verified package can be activated, and activation needs an approval.
 */

import path from 'node:path';

import { appError } from '@ambrosio/kernel';
import {
  ActivatePackageResponse,
  ImportPackageResponse,
  NamespacedKeySchema,
  PackageFlavourOverlaySchema,
  PackageFlavourResponse,
  PackageListResponse,
  ScanPackageResponse,
  compileValidator,
  validate,
  type PackageCard,
} from '@ambrosio/schemas';
import type { Command } from 'commander';

import type { CliContext, CommandModule } from '../context.js';
import { renderTable } from '../output.js';

import { ensureApprovalPath, requestApproval } from './approval-flow.js';
import { throwOnErr } from './infra-shared.js';
import {
  describeRecord,
  failWith,
  invalid,
  nextPageHint,
  readYamlFile,
  requireText,
  writeOwnerOnlyFile,
} from './platform-support.js';

const PAGE_SIZE = 100;
const GIT_URL = /^(?:(?:https?|ssh|git):\/\/|git@)/i;
const COMMIT_SHA = /^[0-9a-f]{40}$/;
const ARCHIVE_SUFFIX = '.ambpack';

const listValidator = compileValidator(PackageListResponse);
const importValidator = compileValidator(ImportPackageResponse);
const scanValidator = compileValidator(ScanPackageResponse);
const activateValidator = compileValidator(ActivatePackageResponse);
const flavourValidator = compileValidator(PackageFlavourResponse);

type ListOptions = { readonly status?: string; readonly tag?: string; readonly cursor?: string };
type ImportOptions = { readonly commit?: string };
type ActivateOptions = { readonly approval?: string };
type ExportOptions = { readonly tag?: string; readonly out?: string };
type FlavourOptions = { readonly file?: string };

function packageKey(raw: string): string {
  const trimmed = raw.trim();
  if (!validate(NamespacedKeySchema, trimmed).ok) {
    return invalid('The package key must be a namespaced key', { key: raw });
  }
  return trimmed;
}

function importSource(
  reference: string,
  opts: ImportOptions,
):
  | { readonly kind: 'git'; readonly ref: string; readonly commit: string }
  | { readonly kind: 'archive' | 'path'; readonly ref: string } {
  const ref = requireText(reference, '<source>');
  if (GIT_URL.test(ref)) {
    const commit = opts.commit?.trim().toLowerCase() ?? '';
    if (!COMMIT_SHA.test(commit)) {
      return invalid('A git source needs --commit with the full 40-character commit sha');
    }
    return { kind: 'git', ref, commit };
  }
  if (opts.commit !== undefined) {
    return invalid('--commit only applies to a git source');
  }
  const absolute = path.resolve(ref);
  return { kind: absolute.endsWith(ARCHIVE_SUFFIX) ? 'archive' : 'path', ref: absolute };
}

async function cmdList(ctx: CliContext, opts: ListOptions): Promise<void> {
  const client = throwOnErr(await ctx.client());
  const listed = throwOnErr(
    await client.request('GET', '/packages', {
      query: { status: opts.status, tag: opts.tag, cursor: opts.cursor },
      schema: listValidator,
    }),
  );
  ctx.output.success(
    listed,
    () =>
      renderTable(
        listed.items.map((card) => ({
          key: card.key,
          version: card.version,
          category: card.category,
          status: card.quarantineStatus,
          active: card.activated ? 'yes' : 'no',
          security: card.securityBadge,
        })),
        [
          { header: 'Package', key: 'key' },
          { header: 'Version', key: 'version' },
          { header: 'Category', key: 'category' },
          { header: 'Status', key: 'status' },
          { header: 'Active', key: 'active' },
          { header: 'Security', key: 'security' },
        ],
        { useColor: ctx.output.useColor },
      ) + nextPageHint(listed.nextCursor),
  );
}

async function cmdImport(ctx: CliContext, reference: string, opts: ImportOptions): Promise<void> {
  const source = importSource(reference, opts);
  const client = throwOnErr(await ctx.client());
  const imported = throwOnErr(
    await client.request('POST', '/packages/import', { body: { source }, schema: importValidator }),
  );
  ctx.output.success(imported, () => {
    const lines = [`quarantined: ${imported.staged.join(', ') || 'none'}`];
    for (const rejected of imported.rejected) {
      lines.push(`rejected #${rejected.index} ${rejected.key ?? ''}: ${rejected.code}`);
    }
    return lines.join('\n');
  });
}

async function cmdScan(ctx: CliContext, rawKey: string): Promise<void> {
  const key = packageKey(rawKey);
  const client = throwOnErr(await ctx.client());
  const scanned = throwOnErr(
    await client.request('POST', '/packages/{key}/scan', {
      params: { key },
      body: {},
      schema: scanValidator,
    }),
  );
  ctx.output.success(scanned, () => describeRecord(scanned));
}

async function findCard(ctx: CliContext, key: string): Promise<PackageCard> {
  const client = throwOnErr(await ctx.client());
  let cursor: string | undefined;
  do {
    const page = throwOnErr(
      await client.request('GET', '/packages', {
        query: { limit: PAGE_SIZE, cursor },
        schema: listValidator,
      }),
    );
    const card = page.items.find((item) => item.key === key);
    if (card !== undefined) {
      return card;
    }
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  return failWith(appError('not_found', `No package ${key} in the catalogue`, { key }));
}

async function cmdActivate(ctx: CliContext, rawKey: string, opts: ActivateOptions): Promise<void> {
  const key = packageKey(rawKey);
  throwOnErr(ensureApprovalPath(ctx, opts.approval));
  const card = await findCard(ctx, key);
  if (card.quarantineStatus !== 'verified') {
    failWith(
      appError(
        'precondition_failed',
        `Package ${key} is ${card.quarantineStatus}; only a verified package can be activated`,
        {
          key,
          hint: `Run \`ambrosio package scan ${key}\` first`,
        },
      ),
    );
  }
  const client = throwOnErr(await ctx.client());
  const grant = throwOnErr(
    await requestApproval(ctx, {
      action: 'package.activate',
      payload: { key, version: card.version },
      binding: { destination: key },
      approvalId: opts.approval,
    }),
  );
  const activated = throwOnErr(
    await client.request('POST', '/packages/{key}/activate', {
      params: { key },
      body: { version: card.version, approvalId: grant.approvalId },
      schema: activateValidator,
    }),
  );
  ctx.output.success(
    activated,
    () => `activated ${activated.key}@${activated.version} (${activated.contentHash})`,
  );
}

async function cmdExport(ctx: CliContext, opts: ExportOptions): Promise<void> {
  const tag = requireText(opts.tag, '--tag');
  const out = requireText(opts.out, '--out');
  const client = throwOnErr(await ctx.client());
  const archive = throwOnErr(await client.request('POST', '/packages/export', { body: { tag } }));
  if (!(archive instanceof Uint8Array)) {
    failWith(appError('external_failed', 'The server did not return a package archive'));
  }
  const written = await writeOwnerOnlyFile(out, archive);
  ctx.output.success(
    { tag, path: written, bytes: archive.byteLength },
    () => `wrote ${archive.byteLength} bytes to ${written}`,
  );
}

async function cmdFlavour(ctx: CliContext, rawKey: string, opts: FlavourOptions): Promise<void> {
  const key = packageKey(rawKey);
  const parsed = await readYamlFile(requireText(opts.file, '--file'), 'The flavour file');
  const checked = validate(PackageFlavourOverlaySchema, parsed);
  if (!checked.ok) {
    failWith(checked.error);
  }
  const client = throwOnErr(await ctx.client());
  const saved = throwOnErr(
    await client.request('PUT', '/packages/{key}/flavour', {
      params: { key },
      body: checked.value,
      schema: flavourValidator,
    }),
  );
  ctx.output.success(
    saved,
    () =>
      `flavour ${saved.key} overlays ${saved.basePackage.key} ${saved.basePackage.versionRange}`,
  );
}

function registerPackage(program: Command, ctx: CliContext): void {
  const pkg = program.command('package').alias('pkg').description('Agent package catalogue');

  pkg
    .command('list')
    .description('List catalogue packages')
    .option('--status <status>', 'quarantined, scanning, blocked or verified')
    .option('--tag <tag>', 'Only packages with this tag')
    .option('--cursor <cursor>', 'Continue from the cursor of a previous page')
    .action(async (opts: ListOptions) => {
      await cmdList(ctx, opts);
    });

  pkg
    .command('import')
    .description('Import a package into quarantine')
    .argument('<source>', 'Local path, .ambpack archive or git URL')
    .option('--commit <sha>', 'Full commit sha (git sources)')
    .action(async (source: string, opts: ImportOptions) => {
      await cmdImport(ctx, source, opts);
    });

  pkg
    .command('scan')
    .description('Run the three scan tiers on a quarantined package')
    .argument('<key>', 'Package key')
    .action(async (key: string) => {
      await cmdScan(ctx, key);
    });

  pkg
    .command('activate')
    .description('Activate a verified package; needs an approval')
    .argument('<key>', 'Package key')
    .option('--approval <id>', 'Approval issued in the console')
    .action(async (key: string, opts: ActivateOptions) => {
      await cmdActivate(ctx, key, opts);
    });

  pkg
    .command('export')
    .description('Export the packages with a tag as a .ambpack bundle')
    .requiredOption('--tag <tag>', 'Tag such as feature:<slug>')
    .requiredOption('--out <path>', 'Where to write the bundle')
    .action(async (opts: ExportOptions) => {
      await cmdExport(ctx, opts);
    });

  pkg
    .command('flavour')
    .description('Apply a flavour overlay without changing the package')
    .argument('<key>', 'Flavour key')
    .requiredOption('--file <path>', 'Flavour YAML file')
    .action(async (key: string, opts: FlavourOptions) => {
      await cmdFlavour(ctx, key, opts);
    });
}

export const packageCommand: CommandModule = {
  name: 'package',
  register: registerPackage,
};
