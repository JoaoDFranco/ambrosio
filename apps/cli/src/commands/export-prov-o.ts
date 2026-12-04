// SPDX-License-Identifier: Apache-2.0
/** `export prov-o`: the provenance graph as JSON-LD or Turtle, to stdout or a private file. */

import { chmod, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { appError } from '@ambrosio/kernel';
import { NamespacedKeySchema, PROV_O_FORMATS, validate } from '@ambrosio/schemas';
import type { Command } from 'commander';

import type { CliContext } from '../context.js';
import { CliExecutionError } from '../program.js';

import { throwOnErr } from './infra-shared.js';

const PRIVATE_FILE_MODE = 0o600;

type ProvOOptions = {
  readonly unit?: string;
  readonly format?: string;
  readonly out?: string;
};

function invalid(message: string, details?: Record<string, unknown>): never {
  throw new CliExecutionError(appError('validation_failed', message, details));
}

function documentText(body: unknown): string {
  return typeof body === 'string' ? body : JSON.stringify(body ?? null);
}

async function cmdProvO(ctx: CliContext, opts: ProvOOptions): Promise<void> {
  if (opts.unit !== undefined && !validate(NamespacedKeySchema, opts.unit).ok) {
    invalid('--unit must be a unit key', { unit: opts.unit });
  }
  const format =
    opts.format === undefined ? undefined : PROV_O_FORMATS.find((f) => f === opts.format);
  if (opts.format !== undefined && format === undefined) {
    invalid(`--format must be one of ${PROV_O_FORMATS.join(', ')}`, { format: opts.format });
  }
  const client = throwOnErr(await ctx.client());
  const body = throwOnErr(
    await client.request('GET', '/exports/prov-o', { query: { unit: opts.unit, format } }),
  );
  const text = documentText(body);
  if (opts.out === undefined) {
    ctx.output.success(
      typeof body === 'string' ? { format: format ?? 'jsonld', document: body } : body,
      () => text,
    );
    return;
  }
  const target = path.resolve(opts.out);
  try {
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, text.endsWith('\n') ? text : `${text}\n`, { mode: PRIVATE_FILE_MODE });
    await chmod(target, PRIVATE_FILE_MODE);
  } catch (cause) {
    throw new CliExecutionError(
      appError(
        'external_failed',
        'The export file could not be written',
        { path: opts.out },
        cause,
      ),
    );
  }
  ctx.output.success({ path: target, bytes: Buffer.byteLength(text) }, () => `wrote ${target}`);
}

/** Adds `prov-o` to the `export` group; it is not a top-level module. */
export function registerProvOSubcommand(exportGroup: Command, ctx: CliContext): void {
  exportGroup
    .command('prov-o')
    .description('Export the provenance graph')
    .option('--unit <key>', 'Limit the export to one unit')
    .option('--format <format>', `Output format: ${PROV_O_FORMATS.join(', ')}`)
    .option('--out <path>', 'Write the document to a file readable only by you')
    .action(async (opts: ProvOOptions) => {
      await cmdProvO(ctx, opts);
    });
}
