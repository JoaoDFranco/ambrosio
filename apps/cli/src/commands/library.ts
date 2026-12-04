// SPDX-License-Identifier: Apache-2.0
/** `library` commands: list, import, export and place the books of the workspace library. */

import path from 'node:path';

import { appError } from '@ambrosio/kernel';
import {
  BOOK_EXPORT_FORMATS,
  BOOK_SHELVES,
  ImportLibraryBookResponse,
  LibraryBookListResponse,
  LibraryBookSummarySchema,
  NamespacedKeySchema,
  PAGE_LIMIT_MAX,
  compileValidator,
  validate,
} from '@ambrosio/schemas';
import type { Command } from 'commander';

import type { CliContext, CommandModule } from '../context.js';
import { renderTable } from '../output.js';

import { throwOnErr } from './infra-shared.js';
import {
  failWith,
  invalid,
  nextPageHint,
  parseWholeNumber,
  pickChoice,
  readInputFile,
  requireText,
  writeOwnerOnlyFile,
} from './platform-support.js';

const listValidator = compileValidator(LibraryBookListResponse);
const importValidator = compileValidator(ImportLibraryBookResponse);
const summaryValidator = compileValidator(LibraryBookSummarySchema);

const IMPORT_FORMATS: Readonly<Record<string, 'md' | 'html'>> = {
  '.md': 'md',
  '.markdown': 'md',
  '.html': 'html',
  '.htm': 'html',
};

type ListOptions = {
  readonly shelf?: string;
  readonly collection?: string;
  readonly tag?: string;
  readonly facet?: string;
  readonly limit?: string;
  readonly cursor?: string;
};
type ImportOptions = { readonly key?: string };
type ExportOptions = { readonly format?: string; readonly out?: string };
type PlaceOptions = {
  readonly shelf?: string;
  readonly tag?: readonly string[];
  readonly collection?: readonly string[];
};

function bookKey(raw: string): string {
  const trimmed = raw.trim();
  if (!validate(NamespacedKeySchema, trimmed).ok) {
    return invalid('The book key must be a namespaced key', { key: raw });
  }
  return trimmed;
}

function collect(value: string, previous: readonly string[] | undefined): string[] {
  return [...(previous ?? []), value];
}

async function cmdList(ctx: CliContext, opts: ListOptions): Promise<void> {
  const shelf =
    opts.shelf === undefined ? undefined : pickChoice(BOOK_SHELVES, opts.shelf, '--shelf');
  const limit =
    opts.limit === undefined
      ? undefined
      : parseWholeNumber(opts.limit, '--limit', 1, PAGE_LIMIT_MAX);
  const client = throwOnErr(await ctx.client());
  const listed = throwOnErr(
    await client.request('GET', '/library/books', {
      query: {
        shelf,
        collection: opts.collection,
        tag: opts.tag,
        facet: opts.facet,
        limit,
        cursor: opts.cursor,
      },
      schema: listValidator,
    }),
  );
  ctx.output.success(
    listed,
    () =>
      renderTable(
        listed.items.map((book) => ({
          key: book.key,
          title: book.title,
          kind: book.kind,
          shelf: book.shelf,
          tags: book.tags.join(', '),
        })),
        [
          { header: 'Book', key: 'key' },
          { header: 'Title', key: 'title' },
          { header: 'Kind', key: 'kind' },
          { header: 'Shelf', key: 'shelf' },
          { header: 'Tags', key: 'tags' },
        ],
        { useColor: ctx.output.useColor },
      ) + nextPageHint(listed.nextCursor),
  );
}

async function cmdImport(ctx: CliContext, file: string, opts: ImportOptions): Promise<void> {
  const format = IMPORT_FORMATS[path.extname(file).toLowerCase()];
  if (format === undefined) {
    invalid('The file must be Markdown (.md) or HTML (.html)', { file });
  }
  const content = await readInputFile(file, 'the book file');
  if (content.trim().length === 0) {
    invalid('The book file is empty', { file });
  }
  const body = { format, content, ...(opts.key === undefined ? {} : { key: bookKey(opts.key) }) };
  const client = throwOnErr(await ctx.client());
  const imported = throwOnErr(
    await client.request('POST', '/library/books/import', { body, schema: importValidator }),
  );
  ctx.output.success(imported, () => `imported ${imported.key} (${imported.astHash})`);
}

async function cmdExport(ctx: CliContext, rawKey: string, opts: ExportOptions): Promise<void> {
  const key = bookKey(rawKey);
  const format = pickChoice(BOOK_EXPORT_FORMATS, opts.format ?? 'md', '--format');
  const client = throwOnErr(await ctx.client());
  const content = throwOnErr(
    await client.request('GET', '/library/books/{key}/export', {
      params: { key },
      query: { format },
    }),
  );
  if (typeof content !== 'string') {
    failWith(appError('external_failed', 'The server did not return the book text'));
  }
  if (opts.out === undefined) {
    ctx.output.success({ key, format, content }, () => content);
    return;
  }
  const written = await writeOwnerOnlyFile(requireText(opts.out, '--out'), content);
  ctx.output.success({ key, format, path: written }, () => `wrote ${written}`);
}

async function cmdPlace(ctx: CliContext, rawKey: string, opts: PlaceOptions): Promise<void> {
  const key = bookKey(rawKey);
  const shelf =
    opts.shelf === undefined ? undefined : pickChoice(BOOK_SHELVES, opts.shelf, '--shelf');
  const body = {
    ...(shelf === undefined ? {} : { shelf }),
    ...(opts.collection === undefined ? {} : { collections: opts.collection }),
    ...(opts.tag === undefined ? {} : { tags: opts.tag }),
  };
  const client = throwOnErr(await ctx.client());
  const placed = throwOnErr(
    await client.request('PUT', '/library/books/{key}/placement', {
      params: { key },
      body,
      schema: summaryValidator,
    }),
  );
  ctx.output.success(
    placed,
    () => `${placed.key}: shelf ${placed.shelf}, tags ${placed.tags.join(', ') || 'none'}`,
  );
}

export const libraryCommand: CommandModule = {
  name: 'library',
  register(program: Command, ctx: CliContext): void {
    const library = program.command('library').description('Books of the workspace library');

    library
      .command('list')
      .description('List books')
      .option('--shelf <shelf>', `Shelf: ${BOOK_SHELVES.join(', ')}`)
      .option('--collection <name>', 'Only books in this collection')
      .option('--tag <tag>', 'Only books with this tag')
      .option('--facet <facet>', 'Only books with this facet')
      .option('--limit <n>', `Page size, up to ${PAGE_LIMIT_MAX}`)
      .option('--cursor <cursor>', 'Continue from the cursor of a previous page')
      .action(async (opts: ListOptions) => {
        await cmdList(ctx, opts);
      });

    library
      .command('import')
      .description('Import a Markdown or HTML file as a book')
      .argument('<file>', 'Path to the file')
      .option('--key <key>', 'Key for the book')
      .action(async (file: string, opts: ImportOptions) => {
        await cmdImport(ctx, file, opts);
      });

    library
      .command('export')
      .description('Export a book')
      .argument('<key>', 'Book key')
      .option('--format <format>', `Format: ${BOOK_EXPORT_FORMATS.join(', ')} (default md)`)
      .option('--out <path>', 'Write to a private file instead of printing')
      .action(async (key: string, opts: ExportOptions) => {
        await cmdExport(ctx, key, opts);
      });

    library
      .command('place')
      .description('Set the shelf, collections and tags of a book')
      .argument('<key>', 'Book key')
      .option('--shelf <shelf>', `Shelf: ${BOOK_SHELVES.join(', ')}`)
      .option('--collection <name>', 'Collection; repeat for several', collect)
      .option('--tag <tag>', 'Tag; repeat for several', collect)
      .action(async (key: string, opts: PlaceOptions) => {
        await cmdPlace(ctx, key, opts);
      });
  },
};
