// SPDX-License-Identifier: Apache-2.0
import type { FastifyInstance } from 'fastify';

import type { UseCaseContext } from '@ambrosio/app-kit';
import { ok, type Result } from '@ambrosio/kernel';
import { LIBRARY_ROUTES, type BookExportFormat } from '@ambrosio/schemas';

import {
  registerCallRoute,
  registerTableRoute,
  tableRoute,
  useCaseContextOf,
  type RouteCall,
  type RouteInput,
} from '../route-kit.js';
import { applyHtmlExportHeaders } from '../knowledge.js';

const listBooksRoute = tableRoute(LIBRARY_ROUTES, 'GET', '/library/books');
const importBookRoute = tableRoute(LIBRARY_ROUTES, 'POST', '/library/books/import');
const getBookRoute = tableRoute(LIBRARY_ROUTES, 'GET', '/library/books/{key}');
const exportBookRoute = tableRoute(LIBRARY_ROUTES, 'GET', '/library/books/{key}/export');
const placementRoute = tableRoute(LIBRARY_ROUTES, 'PUT', '/library/books/{key}/placement');
const mountRoute = tableRoute(LIBRARY_ROUTES, 'POST', '/projects/{slug}/book-mounts');
const unmountRoute = tableRoute(LIBRARY_ROUTES, 'DELETE', '/projects/{slug}/book-mounts/{key}');
const listIndexesRoute = tableRoute(LIBRARY_ROUTES, 'GET', '/brain/indexes');
const reindexRoute = tableRoute(LIBRARY_ROUTES, 'POST', '/brain/indexes/reindex');
const rollbackRoute = tableRoute(LIBRARY_ROUTES, 'POST', '/brain/indexes/{id}/rollback');
const listDlqRoute = tableRoute(LIBRARY_ROUTES, 'GET', '/ingest/dlq');
const replayDlqRoute = tableRoute(LIBRARY_ROUTES, 'POST', '/ingest/dlq/{id}/replay');

/** A rendered book ready to download. */
export type BookExport = {
  readonly format: BookExportFormat;
  readonly filename: string;
  readonly content: string;
};

/**
 * Library books. An import parses Markdown or HTML into the book tree and verifies the
 * round-trip hash before storing; rendering stays inside the service.
 */
export interface LibraryBooksPort {
  list: RouteCall<typeof listBooksRoute>;
  get: RouteCall<typeof getBookRoute>;
  importBook: RouteCall<typeof importBookRoute>;
  exportBook(
    ctx: UseCaseContext,
    input: RouteInput<typeof exportBookRoute>,
  ): Promise<Result<BookExport>>;
  place: RouteCall<typeof placementRoute>;
}

/** Project book mounts; an unmount removes the mount only, never the book. */
export interface ProjectBookMountPort {
  mount: RouteCall<typeof mountRoute>;
  unmount(ctx: UseCaseContext, input: RouteInput<typeof unmountRoute>): Promise<Result<undefined>>;
}

/**
 * Brain indexes. A reindex builds a shadow index and swaps it in only after the golden
 * evaluation passes; a rollback restores the previous index.
 */
export interface BrainIndexPort {
  list: RouteCall<typeof listIndexesRoute>;
  reindex: RouteCall<typeof reindexRoute>;
  rollback: RouteCall<typeof rollbackRoute>;
}

/** Ingest dead letters. Nothing is dropped silently; every item can be replayed. */
export interface IngestDlqPort {
  list: RouteCall<typeof listDlqRoute>;
  replay: RouteCall<typeof replayDlqRoute>;
}

export type LibraryRouteDeps = {
  readonly books: LibraryBooksPort;
  readonly mounts: ProjectBookMountPort;
  readonly indexes: BrainIndexPort;
  readonly dlq: IngestDlqPort;
};

/** Registers library, project book mount, brain index and ingest dead-letter routes. */
export function registerLibraryRoutes(scope: FastifyInstance, deps: LibraryRouteDeps): void {
  const { books, mounts, indexes, dlq } = deps;
  registerCallRoute(scope, listBooksRoute, (ctx, input) => books.list(ctx, input));
  registerCallRoute(scope, importBookRoute, (ctx, input) => books.importBook(ctx, input), {
    created: true,
  });
  registerCallRoute(scope, getBookRoute, (ctx, input) => books.get(ctx, input));

  registerTableRoute(scope, exportBookRoute, async (request, reply) => {
    const ctx = useCaseContextOf(request);
    if (!ctx.ok) {
      return ctx;
    }
    const exported = await books.exportBook(ctx.value, {
      params: request.params,
      query: request.query,
      body: request.body,
    });
    if (!exported.ok) {
      return exported;
    }
    if (exported.value.format === 'html') {
      applyHtmlExportHeaders(reply, exported.value.filename);
    } else {
      void reply
        .header('content-type', 'text/markdown; charset=utf-8')
        .header('content-disposition', `attachment; filename="${exported.value.filename}"`);
    }
    return ok(exported.value.content);
  });

  registerCallRoute(scope, placementRoute, (ctx, input) => books.place(ctx, input));
  registerCallRoute(scope, mountRoute, (ctx, input) => mounts.mount(ctx, input), {
    created: true,
  });
  registerTableRoute(scope, unmountRoute, async (request) => {
    const ctx = useCaseContextOf(request);
    if (!ctx.ok) {
      return ctx;
    }
    const removed = await mounts.unmount(ctx.value, {
      params: request.params,
      query: request.query,
      body: request.body,
    });
    return removed.ok ? ok(null) : removed;
  });
  registerCallRoute(scope, listIndexesRoute, (ctx, input) => indexes.list(ctx, input));
  registerCallRoute(scope, reindexRoute, (ctx, input) => indexes.reindex(ctx, input), {
    created: true,
  });
  registerCallRoute(scope, rollbackRoute, (ctx, input) => indexes.rollback(ctx, input));
  registerCallRoute(scope, listDlqRoute, (ctx, input) => dlq.list(ctx, input));
  registerCallRoute(scope, replayDlqRoute, (ctx, input) => dlq.replay(ctx, input));
}
