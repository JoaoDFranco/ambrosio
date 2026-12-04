// SPDX-License-Identifier: Apache-2.0
/**
 * `ecosystem` commands: scan the local agent tooling and restore an earlier archive.
 *
 * Output carries counts only, never item contents or values. Restoring is not an external
 * write, so it asks for no approval.
 */

import { appError } from '@ambrosio/kernel';
import {
  EcosystemApplyResponse,
  EcosystemScanResponse,
  IsoDateSchema,
  compileValidator,
  validate,
  type EcosystemScanResponse as EcosystemScan,
} from '@ambrosio/schemas';
import type { Command } from 'commander';

import type { ApiClient } from '../client.js';
import type { CliContext, CommandModule } from '../context.js';
import { renderTable } from '../output.js';
import { CliExecutionError } from '../program.js';

import { throwOnErr } from './infra-shared.js';

/** Default chosen: a scan result is stored within moments, so a two second pause keeps polling cheap. */
export const SCAN_POLL_INTERVAL_MS = 2_000 as const;
const SCAN_POLL_MAX_ATTEMPTS = 30;

const scanValidator = compileValidator(EcosystemScanResponse);
const applyValidator = compileValidator(EcosystemApplyResponse);

type ScanOptions = { readonly wait?: boolean };

function invalid(message: string, details?: Record<string, unknown>): never {
  throw new CliExecutionError(appError('validation_failed', message, details));
}

function isRealDate(value: string): boolean {
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(value);
}

async function awaitStoredScan(
  ctx: CliContext,
  client: ApiClient,
  id: string,
): Promise<EcosystemScan> {
  for (let attempt = 1; ; attempt += 1) {
    const fetched = await client.request('GET', '/ecosystem/scans/{id}', {
      params: { id },
      schema: scanValidator,
    });
    if (fetched.ok) {
      return fetched.value;
    }
    if (fetched.error.code !== 'not_found' || attempt >= SCAN_POLL_MAX_ATTEMPTS) {
      throw new CliExecutionError(fetched.error);
    }
    await ctx.sleep(SCAN_POLL_INTERVAL_MS);
  }
}

function countBy(scan: EcosystemScan, key: 'kind' | 'tool'): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const entry of scan.entries) {
    counts[entry[key]] = (counts[entry[key]] ?? 0) + 1;
  }
  return counts;
}

function summarise(scan: EcosystemScan): {
  readonly id: string;
  readonly scannedAt: string;
  readonly entries: number;
  readonly duplicateGroups: number;
  readonly alwaysOnTokens: number;
  readonly onDemandTokens: number;
  readonly byKind: Record<string, number>;
  readonly byTool: Record<string, number>;
} {
  const groups = new Set<string>();
  let alwaysOn = 0;
  let onDemand = 0;
  for (const entry of scan.entries) {
    if (entry.duplicateGroup !== null) {
      groups.add(entry.duplicateGroup);
    }
    alwaysOn += entry.alwaysOnTokens;
    onDemand += entry.onDemandTokens;
  }
  return {
    id: scan.id,
    scannedAt: scan.scannedAt,
    entries: scan.entries.length,
    duplicateGroups: groups.size,
    alwaysOnTokens: alwaysOn,
    onDemandTokens: onDemand,
    byKind: countBy(scan, 'kind'),
    byTool: countBy(scan, 'tool'),
  };
}

function describeCounts(counts: Record<string, number>): string {
  const parts = Object.entries(counts).map(([name, count]) => `${name} ${count}`);
  return parts.length === 0 ? 'none' : parts.join(', ');
}

async function cmdScan(ctx: CliContext, opts: ScanOptions): Promise<void> {
  const client = throwOnErr(await ctx.client());
  const started = throwOnErr(
    await client.request('POST', '/ecosystem/scans', { body: {}, schema: scanValidator }),
  );
  const scan = opts.wait === false ? started : await awaitStoredScan(ctx, client, started.id);
  const summary = summarise(scan);
  ctx.output.success(summary, () =>
    [
      `scan ${summary.id} at ${summary.scannedAt}`,
      `items: ${summary.entries} (${describeCounts(summary.byKind)})`,
      `tools: ${describeCounts(summary.byTool)}`,
      `duplicate groups: ${summary.duplicateGroups}`,
      `tokens: ${summary.alwaysOnTokens} always on, ${summary.onDemandTokens} on demand`,
    ].join('\n'),
  );
}

async function cmdRestore(ctx: CliContext, date: string): Promise<void> {
  if (!validate(IsoDateSchema, date).ok || !isRealDate(date)) {
    invalid('The date must be a real calendar date written YYYY-MM-DD', { date });
  }
  const client = throwOnErr(await ctx.client());
  const restored = throwOnErr(
    await client.request('POST', '/ecosystem/restore', {
      body: { date },
      schema: applyValidator,
    }),
  );
  ctx.output.success(restored, () =>
    renderTable(
      [{ restored: restored.applied, archive: restored.archiveDate }],
      [
        { header: 'Restored items', key: 'restored' },
        { header: 'Archive', key: 'archive' },
      ],
      { useColor: ctx.output.useColor },
    ),
  );
}

export const ecosystemCommand: CommandModule = {
  name: 'ecosystem',
  register(program: Command, ctx: CliContext): void {
    const ecosystem = program.command('ecosystem').description('Local agent tooling inventory');
    ecosystem
      .command('scan')
      .description('Scan the local agent tooling and print summary counts')
      .option('--no-wait', 'Return the scan as started without waiting for the stored result')
      .action(async (opts: ScanOptions) => {
        await cmdScan(ctx, opts);
      });
    ecosystem
      .command('restore')
      .description('Restore the ecosystem archive of a date')
      .argument('<date>', 'Archive date, YYYY-MM-DD')
      .action(async (date: string) => {
        await cmdRestore(ctx, date);
      });
  },
};
