// SPDX-License-Identifier: Apache-2.0
/**
 * `brain mount`, `brain sync`, `brain outbox` and `brain promote`. Promotion into a team brain is
 * an external write: it needs an approval bound to the exact scope, items and base revision, and a
 * gate block is printed with the stage that stopped each item.
 */

import { appError, hashPayload } from '@ambrosio/kernel';
import {
  BrainMountListResponse,
  BrainMountSchema,
  BrainSyncResponse,
  MOUNT_ACCESS_MODES,
  PromoteBrainResponse,
  TEAM_OUTBOX_STATUSES,
  TeamOutboxListResponse,
  compileValidator,
} from '@ambrosio/schemas';
import type { Command } from 'commander';

import type { CliContext } from '../context.js';
import { renderTable } from '../output.js';

import { requestApproval } from './approval-flow.js';
import { throwOnErr } from './infra-shared.js';
import {
  failWith,
  invalid,
  nextPageHint,
  parseWholeNumber,
  pickChoice,
  requireBrainScope,
  requireText,
  requireUuid,
} from './platform-support.js';

const mountValidator = compileValidator(BrainMountSchema);
const mountListValidator = compileValidator(BrainMountListResponse);
const syncValidator = compileValidator(BrainSyncResponse);
const outboxValidator = compileValidator(TeamOutboxListResponse);
const promoteValidator = compileValidator(PromoteBrainResponse);

type ListOptions = { readonly cursor?: string };
type AddOptions = { readonly url?: string; readonly mode?: string };
type OutboxOptions = ListOptions & { readonly status?: string };
type PromoteOptions = {
  readonly scope?: string;
  readonly baseRev?: string;
  readonly approval?: string;
};

function mountUrl(raw: string | undefined): string {
  const text = requireText(raw, '--url');
  let parsed: URL;
  try {
    parsed = new URL(text);
  } catch {
    return invalid('--url must be an absolute http or https URL', { url: text });
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return invalid('--url must be an absolute http or https URL', { url: text });
  }
  return text;
}

async function cmdMountList(ctx: CliContext, opts: ListOptions): Promise<void> {
  const client = throwOnErr(await ctx.client());
  const listed = throwOnErr(
    await client.request('GET', '/brain/mounts', {
      query: { cursor: opts.cursor },
      schema: mountListValidator,
    }),
  );
  ctx.output.success(
    listed,
    () =>
      renderTable(
        listed.items.map((mount) => ({
          id: mount.id,
          scope: mount.scope,
          mode: mount.mode,
          url: mount.url,
          lastSync: mount.lastSyncAt ?? 'never',
        })),
        [
          { header: 'Mount', key: 'id' },
          { header: 'Scope', key: 'scope' },
          { header: 'Mode', key: 'mode' },
          { header: 'URL', key: 'url' },
          { header: 'Last sync', key: 'lastSync' },
        ],
        { useColor: ctx.output.useColor },
      ) + nextPageHint(listed.nextCursor),
  );
}

async function cmdMountAdd(ctx: CliContext, scope: string, opts: AddOptions): Promise<void> {
  const body = {
    scope: requireBrainScope(scope, '<scope>'),
    url: mountUrl(opts.url),
    mode: pickChoice(MOUNT_ACCESS_MODES, opts.mode, '--mode'),
  };
  const client = throwOnErr(await ctx.client());
  const mount = throwOnErr(
    await client.request('POST', '/brain/mounts', { body, schema: mountValidator }),
  );
  ctx.output.success(mount, () => `mounted ${mount.scope} as ${mount.id} (${mount.mode})`);
}

async function cmdMountRemove(ctx: CliContext, rawId: string): Promise<void> {
  const id = requireUuid(rawId, 'The mount');
  const client = throwOnErr(await ctx.client());
  throwOnErr(await client.request('DELETE', '/brain/mounts/{id}', { params: { id } }));
  ctx.output.success({ id, removed: true }, () => `removed mount ${id}`);
}

async function allMountIds(ctx: CliContext): Promise<string[]> {
  const client = throwOnErr(await ctx.client());
  const ids: string[] = [];
  let cursor: string | undefined;
  do {
    const page = throwOnErr(
      await client.request('GET', '/brain/mounts', {
        query: { cursor },
        schema: mountListValidator,
      }),
    );
    ids.push(...page.items.map((mount) => mount.id));
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  return ids;
}

function describeSync(id: string, result: BrainSyncResponse): string {
  switch (result.kind) {
    case 'scheduled':
      return `${id}: sync scheduled for ${result.nextRunAt} (jitter ${result.jitterSeconds}s)`;
    case 'pulled':
      return `${id}: pulled ${result.pulled}, skipped ${result.skipped} at ${result.completedAt}`;
  }
}

async function cmdSync(ctx: CliContext, rawId: string | undefined): Promise<void> {
  const ids = rawId === undefined ? await allMountIds(ctx) : [requireUuid(rawId, 'The mount')];
  const client = throwOnErr(await ctx.client());
  const results: { readonly id: string; readonly result: BrainSyncResponse }[] = [];
  for (const id of ids) {
    const result = throwOnErr(
      await client.request('POST', '/brain/mounts/{id}/sync', {
        params: { id },
        body: {},
        schema: syncValidator,
      }),
    );
    results.push({ id, result });
  }
  ctx.output.success(results, () =>
    results.length === 0
      ? 'no mounts to sync'
      : results.map((entry) => describeSync(entry.id, entry.result)).join('\n'),
  );
}

async function cmdOutbox(ctx: CliContext, opts: OutboxOptions): Promise<void> {
  const status =
    opts.status === undefined
      ? undefined
      : pickChoice(TEAM_OUTBOX_STATUSES, opts.status, '--status');
  const client = throwOnErr(await ctx.client());
  const listed = throwOnErr(
    await client.request('GET', '/brain/outbox', {
      query: { status, cursor: opts.cursor },
      schema: outboxValidator,
    }),
  );
  ctx.output.success(
    listed,
    () =>
      renderTable(
        listed.items.map((item) => ({
          id: item.id,
          scope: item.scope,
          unit: item.unitKey,
          status: item.status,
          stage: item.blockedStage === null ? '' : String(item.blockedStage),
        })),
        [
          { header: 'Item', key: 'id' },
          { header: 'Scope', key: 'scope' },
          { header: 'Unit', key: 'unit' },
          { header: 'Status', key: 'status' },
          { header: 'Blocked at stage', key: 'stage' },
        ],
        { useColor: ctx.output.useColor },
      ) + nextPageHint(listed.nextCursor),
  );
}

async function cmdPromote(
  ctx: CliContext,
  items: readonly string[],
  opts: PromoteOptions,
): Promise<void> {
  const scope = requireBrainScope(requireText(opts.scope, '--scope'), '--scope');
  if (scope === 'personal') {
    invalid('--scope must name a team or company brain');
  }
  const baseRev = parseWholeNumber(
    requireText(opts.baseRev, '--base-rev'),
    '--base-rev',
    0,
    2_147_483_647,
  );
  const cleaned = items.map((item) => item.trim());
  if (cleaned.length === 0 || cleaned.some((item) => item.length === 0)) {
    invalid('Give at least one item to promote');
  }
  const payload = { scope, items: cleaned, baseRev };
  const client = throwOnErr(await ctx.client());
  const grant = throwOnErr(
    await requestApproval(ctx, {
      action: 'brain.promote',
      payload,
      binding: { destination: scope },
      approvalId: opts.approval,
    }),
  );
  const result = throwOnErr(
    await client.request('POST', '/brain/promote', {
      body: { ...payload, payloadHash: hashPayload(payload), approvalId: grant.approvalId },
      schema: promoteValidator,
    }),
  );
  ctx.output.success(result, () => {
    const lines = [
      `promoted: ${result.promoted.length === 0 ? 'none' : result.promoted.join(', ')}`,
    ];
    for (const blocked of result.blocked) {
      lines.push(`blocked at stage ${blocked.stage}: ${blocked.item} (${blocked.reason})`);
    }
    return lines.join('\n');
  });
  if (result.promoted.length === 0) {
    failWith(
      appError('precondition_failed', 'Nothing was promoted; every item was stopped by the gate', {
        blocked: result.blocked,
      }),
    );
  }
}

export function registerFederationSubcommands(brain: Command, ctx: CliContext): void {
  const mount = brain.command('mount').description('Federated brain mounts');
  mount
    .command('list')
    .description('List the mounted brains')
    .option('--cursor <cursor>', 'Continue from the cursor of a previous page')
    .action(async (opts: ListOptions) => {
      await cmdMountList(ctx, opts);
    });
  mount
    .command('add')
    .description('Mount a brain')
    .argument('<scope>', 'Brain scope: team:<name> or company:<name>')
    .requiredOption('--url <url>', 'Address of the federated brain')
    .requiredOption('--mode <mode>', `Access mode: ${MOUNT_ACCESS_MODES.join(', ')}`)
    .action(async (scope: string, opts: AddOptions) => {
      await cmdMountAdd(ctx, scope, opts);
    });
  mount
    .command('remove')
    .description('Remove a mount')
    .argument('<id>', 'Mount id')
    .action(async (id: string) => {
      await cmdMountRemove(ctx, id);
    });

  brain
    .command('sync')
    .description('Pull one mount, or every mount when none is given')
    .argument('[mount-id]', 'Mount id')
    .action(async (id: string | undefined) => {
      await cmdSync(ctx, id);
    });

  brain
    .command('outbox')
    .description('List items staged for promotion into team brains')
    .option('--status <status>', `Filter: ${TEAM_OUTBOX_STATUSES.join(', ')}`)
    .option('--cursor <cursor>', 'Continue from the cursor of a previous page')
    .action(async (opts: OutboxOptions) => {
      await cmdOutbox(ctx, opts);
    });

  brain
    .command('promote')
    .description('Promote items into a team brain; needs an approval')
    .argument('<item...>', 'Unit keys to promote')
    .requiredOption('--scope <scope>', 'Target team or company brain')
    .requiredOption('--base-rev <n>', 'Target brain revision the promotion is checked against')
    .option('--approval <id>', 'Approval issued in the console')
    .action(async (items: string[], opts: PromoteOptions) => {
      await cmdPromote(ctx, items, opts);
    });
}
