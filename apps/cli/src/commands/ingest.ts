// SPDX-License-Identifier: Apache-2.0
/**
 * `ingest` command: upload one file for the knowledge pipeline.
 *
 * Only a single regular file is accepted; directories and restricted material are refused
 * before anything is read or sent.
 */

import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { appError } from '@ambrosio/kernel';
import {
  CLASSIFICATIONS,
  IngestResponse,
  SourceResponse,
  compileValidator,
} from '@ambrosio/schemas';
import type { Command } from 'commander';

import type { CliContext, CommandModule } from '../context.js';
import { CliExecutionError } from '../program.js';

import { throwOnErr } from './infra-shared.js';

/** Largest upload the server accepts; a bigger file is refused before it is read. */
export const INGEST_MAX_BYTES = 26_214_400 as const;

const INGEST_CLASSIFICATIONS = CLASSIFICATIONS.filter((value) => value !== 'restricted');

const sourceValidator = compileValidator(SourceResponse);
const ingestValidator = compileValidator(IngestResponse);

type IngestOptions = {
  readonly classification?: string;
  readonly note?: string;
};

function invalid(message: string, details?: Record<string, unknown>): never {
  throw new CliExecutionError(appError('validation_failed', message, details));
}

function chosenClassification(
  raw: string | undefined,
): (typeof INGEST_CLASSIFICATIONS)[number] | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (raw === 'restricted') {
    return invalid('Restricted material is never ingested from the command line');
  }
  const match = INGEST_CLASSIFICATIONS.find((value) => value === raw);
  if (match === undefined) {
    return invalid(`--classification must be one of ${INGEST_CLASSIFICATIONS.join(', ')}`, {
      classification: raw,
    });
  }
  return match;
}

async function readRegularFile(
  target: string,
): Promise<{ readonly absolute: string; readonly bytes: Buffer }> {
  const absolute = path.resolve(target);
  let info;
  try {
    info = await stat(absolute);
  } catch {
    throw new CliExecutionError(appError('not_found', 'No such file', { path: target }));
  }
  if (info.isDirectory()) {
    return invalid('Directories are not ingested; pass one file', { path: target });
  }
  if (!info.isFile()) {
    return invalid('Only regular files are ingested', { path: target });
  }
  if (info.size > INGEST_MAX_BYTES) {
    return invalid('The file is larger than the upload limit', {
      bytes: info.size,
      limit: INGEST_MAX_BYTES,
    });
  }
  try {
    return { absolute, bytes: await readFile(absolute) };
  } catch (cause) {
    throw new CliExecutionError(
      appError('external_failed', 'The file could not be read', { path: target }, cause),
    );
  }
}

async function cmdIngest(ctx: CliContext, target: string, opts: IngestOptions): Promise<void> {
  const classification = chosenClassification(opts.classification);
  const file = await readRegularFile(target);
  const name = path.basename(file.absolute);
  const client = throwOnErr(await ctx.client());

  let sourceId: string | undefined;
  if (classification !== undefined) {
    const source = throwOnErr(
      await client.request('POST', '/sources', {
        body: { uri: pathToFileURL(file.absolute).href, title: name, classification },
        schema: sourceValidator,
      }),
    );
    sourceId = source.id;
  }

  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(file.bytes)]), name);
  if (sourceId !== undefined) {
    form.append('sourceId', sourceId);
  }
  if (opts.note !== undefined) {
    form.append('note', opts.note);
  }
  const started = throwOnErr(
    await client.request('POST', '/ingest', { form, schema: ingestValidator }),
  );
  ctx.output.success(started, () => `ingest ${started.id} ${started.status}`);
}

export const ingestCommands: CommandModule = {
  name: 'ingest',
  register(program: Command, ctx: CliContext): void {
    program
      .command('ingest')
      .description('Upload one file for the knowledge pipeline')
      .argument('<path>', 'File to ingest')
      .option(
        '--classification <level>',
        `Classification of the material: ${INGEST_CLASSIFICATIONS.join(', ')}`,
      )
      .option('--note <text>', 'Note stored with the upload')
      .action(async (target: string, opts: IngestOptions) => {
        await cmdIngest(ctx, target, opts);
      });
  },
};
