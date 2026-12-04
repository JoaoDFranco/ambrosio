// SPDX-License-Identifier: Apache-2.0
/**
 * `agent` commands: list, import, export, propose and trust agent packages.
 *
 * An imported agent always starts in trial with its scripts disabled. Trusting an agent and
 * proposing it to a catalogue are external writes and go through the approval flow.
 */

import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';

import { appError } from '@ambrosio/kernel';
import {
  AgentExportResponse,
  AgentImportResponse,
  AgentListResponse,
  AgentProposalResponse,
  AgentResponse,
  NamespacedKeySchema,
  SemVerSchema,
  compileValidator,
  validate,
  type ExportAgentRequest,
  type ImportAgentRequest,
} from '@ambrosio/schemas';
import type { Command } from 'commander';

import type { CliContext, CommandModule } from '../context.js';
import { renderTable } from '../output.js';
import { CliExecutionError } from '../program.js';

import { requestApproval } from './approval-flow.js';
import { throwOnErr } from './infra-shared.js';

/** Catalogue sources read `<catalogue id>:<agent key>@<version>`. */
export const CATALOGUE_KEY_PATTERN =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):([a-z0-9]+(?:-[a-z0-9]+)*(?:\/[a-z0-9]+(?:-[a-z0-9]+)*)*)@(.+)$/;

const COMMIT_PATTERN = /^[0-9a-f]{40}$/;
const GIT_URL_PATTERN = /^(?:[a-z][a-z0-9+.-]*:\/\/|git@)/i;
const RATIONALE_MAX = 2_000;
const BAG_LAYERS = ['team', 'public'] as const;

const listValidator = compileValidator(AgentListResponse);
const importValidator = compileValidator(AgentImportResponse);
const exportValidator = compileValidator(AgentExportResponse);
const agentValidator = compileValidator(AgentResponse);
const proposalValidator = compileValidator(AgentProposalResponse);

type ListOptions = { readonly available?: boolean };
type ImportOptions = { readonly commit?: string };
type ExportOptions = { readonly withBag?: string };
type ProposeOptions = { readonly rationale?: string; readonly approval?: string };
type TrustOptions = { readonly version?: string; readonly approval?: string };

function invalid(message: string, details?: Record<string, unknown>): never {
  throw new CliExecutionError(appError('validation_failed', message, details));
}

function checkedKey(key: string): string {
  if (!validate(NamespacedKeySchema, key).ok) {
    return invalid('The agent key must look like namespace/name', { key });
  }
  return key;
}

async function importSource(
  target: string,
  opts: ImportOptions,
): Promise<ImportAgentRequest['source']> {
  const catalogue = CATALOGUE_KEY_PATTERN.exec(target);
  if (catalogue !== null) {
    const version = catalogue[3] ?? '';
    if (!validate(SemVerSchema, version).ok) {
      return invalid('The catalogue version must be a semantic version', { version });
    }
    return {
      kind: 'catalogue',
      catalogueId: catalogue[1] ?? '',
      key: catalogue[2] ?? '',
      version,
    };
  }
  if (GIT_URL_PATTERN.test(target)) {
    if (opts.commit === undefined || !COMMIT_PATTERN.test(opts.commit)) {
      return invalid('A git source must be pinned with --commit <40 hex characters>', {
        url: target,
      });
    }
    return { kind: 'git', url: target, commit: opts.commit };
  }
  if (opts.commit !== undefined) {
    return invalid('--commit applies to git sources only');
  }
  const absolute = path.resolve(target);
  let info;
  try {
    info = await stat(absolute);
  } catch {
    throw new CliExecutionError(appError('not_found', 'No such path', { path: target }));
  }
  if (info.isDirectory()) {
    return { kind: 'folder', path: absolute };
  }
  if (!info.isFile()) {
    return invalid('Only a folder or a regular file can be imported', { path: target });
  }
  const bytes = await readFile(absolute);
  const digest = createHash('sha256').update(bytes).digest('hex');
  return { kind: 'archive', path: absolute, sha256: `sha256:${digest}` };
}

async function cmdAgentList(ctx: CliContext, opts: ListOptions): Promise<void> {
  const client = throwOnErr(await ctx.client());
  const listed = throwOnErr(await client.request('GET', '/agents', { schema: listValidator }));
  const items =
    opts.available === true
      ? listed.items.filter((item) => item.trust === 'trusted')
      : listed.items;
  ctx.output.success({ ...listed, items }, () =>
    renderTable(
      items.map((item) => ({
        key: item.key,
        version: item.version,
        trust: item.trust,
        description: item.description,
      })),
      [
        { header: 'Key', key: 'key' },
        { header: 'Version', key: 'version' },
        { header: 'Trust', key: 'trust' },
        { header: 'Description', key: 'description' },
      ],
      { useColor: ctx.output.useColor },
    ),
  );
}

async function cmdAgentImport(ctx: CliContext, target: string, opts: ImportOptions): Promise<void> {
  const source = await importSource(target, opts);
  const client = throwOnErr(await ctx.client());
  const imported = throwOnErr(
    await client.request('POST', '/agents/import', {
      body: { source },
      schema: importValidator,
    }),
  );
  ctx.output.success(imported, () => {
    const diff = imported.permissionDiff;
    const lines = [
      `${imported.manifest.metadata.key}@${imported.manifest.metadata.version} imported as ${imported.status}`,
      `permissions requested: ${diff.requested.join(', ') || 'none'}`,
      `permissions granted:   ${diff.granted.join(', ') || 'none'}`,
      `permissions denied:    ${diff.denied.join(', ') || 'none'}`,
      `scripts (disabled until trusted): ${imported.scripts.join(', ') || 'none'}`,
    ];
    return lines.join('\n');
  });
}

async function cmdAgentExport(ctx: CliContext, key: string, opts: ExportOptions): Promise<void> {
  checkedKey(key);
  let mode: ExportAgentRequest['mode'] = 'skill';
  if (opts.withBag !== undefined) {
    const layer = BAG_LAYERS.find((value) => value === opts.withBag);
    if (layer === undefined) {
      invalid(`--with-bag must be one of ${BAG_LAYERS.join(', ')}`, { layer: opts.withBag });
    } else {
      mode = layer === 'team' ? 'skill+team' : 'skill+public';
    }
  }
  const client = throwOnErr(await ctx.client());
  const exported = throwOnErr(
    await client.request('POST', '/agents/{key}/export', {
      params: { key },
      body: { mode },
      schema: exportValidator,
    }),
  );
  ctx.output.success(exported, () => `exported ${key} (${mode}) to ${exported.path}`);
}

async function cmdAgentPropose(ctx: CliContext, key: string, opts: ProposeOptions): Promise<void> {
  checkedKey(key);
  const rationale = (opts.rationale ?? `Propose ${key} to the catalogue`).trim();
  if (rationale.length === 0 || rationale.length > RATIONALE_MAX) {
    invalid(`--rationale must be 1 to ${RATIONALE_MAX} characters`);
  }
  const client = throwOnErr(await ctx.client());
  const grant = throwOnErr(
    await requestApproval(ctx, {
      action: 'catalogue.propose',
      payload: { agentKey: key, rationale },
      binding: {},
      approvalId: opts.approval,
    }),
  );
  const proposal = throwOnErr(
    await client.request('POST', '/agents/{key}/propose', {
      params: { key },
      body: { rationale, approvalId: grant.approvalId },
      schema: proposalValidator,
    }),
  );
  ctx.output.success(proposal, () => `proposal ${proposal.id} for ${key}: ${proposal.status}`);
}

async function cmdAgentTrust(ctx: CliContext, key: string, opts: TrustOptions): Promise<void> {
  checkedKey(key);
  const version = opts.version;
  if (version === undefined || !validate(SemVerSchema, version).ok) {
    return invalid('--version must be a semantic version');
  }
  const client = throwOnErr(await ctx.client());
  const current = throwOnErr(
    await client.request('GET', '/agents/{key}', {
      params: { key },
      schema: agentValidator,
    }),
  );
  if (current.manifest.metadata.version !== version) {
    return invalid('--version does not match the current version of the agent', {
      requested: version,
      current: current.manifest.metadata.version,
    });
  }
  const grant = throwOnErr(
    await requestApproval(ctx, {
      action: 'agent.trust',
      payload: {
        agentKey: key,
        version,
        contentHash: current.manifest.metadata.contentHash,
        permissionsGranted: current.manifest.spec.permissions,
      },
      binding: {},
      approvalId: opts.approval,
    }),
  );
  const trusted = throwOnErr(
    await client.request('POST', '/agents/{key}/trust', {
      params: { key },
      body: { version, approvalId: grant.approvalId },
      schema: agentValidator,
    }),
  );
  ctx.output.success(
    trusted,
    () =>
      `${trusted.manifest.metadata.key}@${trusted.manifest.metadata.version} is ${trusted.trust}`,
  );
}

export const agentCommand: CommandModule = {
  name: 'agent',
  register(program: Command, ctx: CliContext): void {
    const agent = program.command('agent').description('Agent packages');
    agent
      .command('list')
      .description('List installed agents')
      .option('--available', 'Only agents that are trusted and can be used')
      .action(async (opts: ListOptions) => {
        await cmdAgentList(ctx, opts);
      });
    agent
      .command('import')
      .description('Import an agent from a folder, an archive, a pinned git URL or a catalogue')
      .argument('<source>', 'Path, git URL or <catalogue id>:<key>@<version>')
      .option('--commit <sha>', 'Commit to pin a git source to (40 hex characters)')
      .action(async (source: string, opts: ImportOptions) => {
        await cmdAgentImport(ctx, source, opts);
      });
    agent
      .command('export')
      .description('Export an agent as a skill')
      .argument('<key>', 'Agent key')
      .option('--with-bag <layer>', `Include a knowledge bag: ${BAG_LAYERS.join(', ')}`)
      .action(async (key: string, opts: ExportOptions) => {
        await cmdAgentExport(ctx, key, opts);
      });
    agent
      .command('propose')
      .description('Propose an agent to the catalogue (needs approval)')
      .argument('<key>', 'Agent key')
      .option('--rationale <text>', 'Why the agent belongs in the catalogue')
      .option('--approval <id>', 'Approval issued in the console')
      .action(async (key: string, opts: ProposeOptions) => {
        await cmdAgentPropose(ctx, key, opts);
      });
    agent
      .command('trust')
      .description('Trust one version of an agent (needs approval)')
      .argument('<key>', 'Agent key')
      .requiredOption('--version <version>', 'Version to trust')
      .option('--approval <id>', 'Approval issued in the console')
      .action(async (key: string, opts: TrustOptions) => {
        await cmdAgentTrust(ctx, key, opts);
      });
  },
};
