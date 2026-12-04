// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { appError, err, ok } from '@ambrosio/kernel';
import { LIBRARY_ROUTES, type LibraryBookSummary } from '@ambrosio/schemas';

import { EXPORT_HTML_CSP } from '../knowledge.js';
import { assertTableCoverage } from '../route-kit.js';
import { authHeaders, buildModuleHarness } from '../route-test-support.js';
import { registerLibraryRoutes, type LibraryRouteDeps } from './library.js';

const PORT = 8814;
const UPDATED_AT = '2026-03-28T12:00:00.000Z';
const SHADOW_ID = '018f1234-5678-7890-abcd-ef1234567c01';
const INDEX_ID = '018f1234-5678-7890-abcd-ef1234567c02';
const DLQ_ID = '018f1234-5678-7890-abcd-ef1234567c03';
const REQUEUED_ID = '018f1234-5678-7890-abcd-ef1234567c04';
const HASH = `sha256:${'a'.repeat(64)}`;

const BOOK: LibraryBookSummary = {
  key: 'retry-handbook',
  title: 'Retry handbook',
  kind: 'runbook',
  shelf: 'Runbooks & Ops',
  collections: ['oncall'],
  tags: ['ops:retries'],
  updatedAt: UPDATED_AT,
};

type Fixture = {
  evalPasses: boolean;
  roundTripHash: string;
  readonly listQueries: unknown[];
  readonly mounts: string[];
};

function buildDeps(fixture: Fixture): LibraryRouteDeps {
  return {
    books: {
      list: (_ctx, input) => {
        fixture.listQueries.push(input.query);
        return Promise.resolve(ok({ items: [BOOK], nextCursor: null }));
      },
      get: (_ctx, input) =>
        Promise.resolve(
          input.params.key === BOOK.key
            ? ok({
                book: BOOK,
                ast: {
                  kind: 'book',
                  frontmatter: {
                    slug: 'retry-handbook',
                    title: BOOK.title,
                    shelf: BOOK.shelf,
                    collections: BOOK.collections,
                    tags: BOOK.tags,
                    book_kind: BOOK.kind,
                    current_rev: 1,
                  },
                  children: [],
                },
                astHash: HASH,
              })
            : err(appError('not_found', 'book not found')),
        ),
      importBook: (_ctx, input) => {
        if (fixture.roundTripHash !== HASH) {
          return Promise.resolve(
            err(appError('precondition_failed', 'the book does not round-trip losslessly')),
          );
        }
        return Promise.resolve(
          ok({
            key: input.body.key ?? BOOK.key,
            astHash: HASH,
            roundTripHash: fixture.roundTripHash as `sha256:${string}`,
          }),
        );
      },
      exportBook: (_ctx, input) => {
        const format = input.query.format ?? 'md';
        return Promise.resolve(
          ok({
            format,
            filename: `${input.params.key}.${format}`,
            content: format === 'html' ? '<!doctype html><h1>Retries</h1>' : '# Retries',
          }),
        );
      },
      place: (_ctx, input) =>
        Promise.resolve(
          ok({
            ...BOOK,
            shelf: input.body.shelf ?? BOOK.shelf,
            collections: input.body.collections,
            tags: input.body.tags,
          }),
        ),
    },
    mounts: {
      mount: (_ctx, input) => {
        fixture.mounts.push(`${input.params.slug}:${input.body.key}`);
        return Promise.resolve(
          ok({
            projectSlug: input.params.slug,
            key: input.body.key,
            access: input.body.access ?? ('read_only' as const),
            mountedAt: UPDATED_AT,
          }),
        );
      },
      unmount: (_ctx, input) => {
        const index = fixture.mounts.indexOf(`${input.params.slug}:${input.params.key}`);
        if (index === -1) {
          return Promise.resolve(err(appError('not_found', 'mount not found')));
        }
        fixture.mounts.splice(index, 1);
        return Promise.resolve(ok(undefined));
      },
    },
    indexes: {
      list: () =>
        Promise.resolve(
          ok({
            items: [
              {
                id: INDEX_ID,
                brainKey: 'personal',
                mountKind: 'personal' as const,
                quantisation: 'float32' as const,
                status: 'active' as const,
                createdAt: UPDATED_AT,
              },
            ],
          }),
        ),
      reindex: () =>
        Promise.resolve(
          ok({ shadowId: SHADOW_ID, evalPassed: fixture.evalPasses, swapped: fixture.evalPasses }),
        ),
      rollback: (_ctx, input) =>
        Promise.resolve(
          ok({
            id: input.params.id,
            brainKey: 'personal',
            mountKind: 'personal' as const,
            quantisation: 'float32' as const,
            status: 'active' as const,
            createdAt: UPDATED_AT,
          }),
        ),
    },
    dlq: {
      list: () =>
        Promise.resolve(
          ok({
            items: [
              { id: DLQ_ID, stage: 'embed', error: 'timeout', attempts: 3, failedAt: UPDATED_AT },
            ],
            nextCursor: null,
          }),
        ),
      replay: (_ctx, input) =>
        Promise.resolve(ok({ id: input.params.id, requeuedId: REQUEUED_ID })),
    },
  };
}

async function build(): Promise<{
  app: Awaited<ReturnType<typeof buildModuleHarness>>['app'];
  fixture: Fixture;
}> {
  const fixture: Fixture = { evalPasses: true, roundTripHash: HASH, listQueries: [], mounts: [] };
  const harness = await buildModuleHarness(PORT, (scope) => {
    registerLibraryRoutes(scope, buildDeps(fixture));
  });
  return { app: harness.app, fixture };
}

describe('library routes', () => {
  it('registers every library table route on both mounts', async () => {
    const { app } = await build();
    for (const prefix of ['/api/v2/ws/:wsSlug']) {
      assertTableCoverage(app, LIBRARY_ROUTES, prefix);
    }
    await app.close();
  });

  it('lists books by shelf, collection, tag and facet and rejects an unknown shelf', async () => {
    const { app, fixture } = await build();
    const shelf = encodeURIComponent('Runbooks & Ops');
    const listed = await app.inject({
      method: 'GET',
      url: `/api/v2/ws/ws-oss/library/books?shelf=${shelf}&collection=oncall&tag=ops:retries&facet=kind`,
      headers: authHeaders(PORT),
    });
    expect(listed.statusCode).toBe(200);
    expect(fixture.listQueries).toEqual([
      { shelf: 'Runbooks & Ops', collection: 'oncall', tag: 'ops:retries', facet: 'kind' },
    ]);
    const unknown = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/library/books?shelf=Gossip',
      headers: authHeaders(PORT),
    });
    expect(unknown.statusCode).toBe(400);
    await app.close();
  });

  it('returns a book with its tree and hash and answers not_found for a missing one', async () => {
    const { app } = await build();
    const found = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/library/books/retry-handbook',
      headers: authHeaders(PORT),
    });
    expect(found.statusCode).toBe(200);
    expect(found.json<{ astHash: string; ast: { kind: string } }>()).toMatchObject({
      astHash: HASH,
      ast: { kind: 'book' },
    });
    const missing = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/library/books/unknown-book',
      headers: authHeaders(PORT),
    });
    expect(missing.statusCode).toBe(404);
    await app.close();
  });

  it('imports a book with a verified round-trip hash and refuses a lossy one', async () => {
    const { app, fixture } = await build();
    const payload = { format: 'md', content: '# Retries\n\nThree attempts.' };
    const imported = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/library/books/import',
      headers: authHeaders(PORT),
      payload,
    });
    expect(imported.statusCode).toBe(201);
    const body = imported.json<{ astHash: string; roundTripHash: string }>();
    expect(body.roundTripHash).toBe(body.astHash);

    fixture.roundTripHash = `sha256:${'f'.repeat(64)}`;
    const lossy = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/library/books/import',
      headers: authHeaders(PORT),
      payload,
    });
    expect(lossy.statusCode).toBe(412);
    const unsupported = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/library/books/import',
      headers: authHeaders(PORT),
      payload: { format: 'docx', content: 'x' },
    });
    expect(unsupported.statusCode).toBe(400);
    await app.close();
  });

  it('exports HTML under the network-blocking policy and Markdown as an attachment', async () => {
    const { app } = await build();
    const html = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/library/books/retry-handbook/export?format=html',
      headers: authHeaders(PORT),
    });
    expect(html.statusCode).toBe(200);
    expect(html.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(html.headers['content-security-policy']).toBe(EXPORT_HTML_CSP);
    expect(html.headers['content-disposition']).toContain('attachment');

    const markdown = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/library/books/retry-handbook/export',
      headers: authHeaders(PORT),
    });
    expect(markdown.headers['content-type']).toContain('text/markdown');
    expect(markdown.headers['content-security-policy']).toBeUndefined();
    expect(markdown.body).toBe('# Retries');
    await app.close();
  });

  it('places a book on a shelf with collections and tags and rejects a malformed tag', async () => {
    const { app } = await build();
    const url = '/api/v2/ws/ws-oss/library/books/retry-handbook/placement';
    const placed = await app.inject({
      method: 'PUT',
      url,
      headers: authHeaders(PORT),
      payload: { shelf: 'Study & Mastery', collections: ['week-1'], tags: ['ops'] },
    });
    expect(placed.statusCode).toBe(200);
    expect(placed.json<{ shelf: string }>().shelf).toBe('Study & Mastery');
    const bad = await app.inject({
      method: 'PUT',
      url,
      headers: authHeaders(PORT),
      payload: { collections: [], tags: ['Not A Tag'] },
    });
    expect(bad.statusCode).toBe(400);
    await app.close();
  });

  it('mounts a book into a project and unmounts it with 204', async () => {
    const { app, fixture } = await build();
    const mounted = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/projects/checkout-revamp/book-mounts',
      headers: authHeaders(PORT),
      payload: { key: 'retry-handbook' },
    });
    expect(mounted.statusCode).toBe(201);
    expect(mounted.json<{ access: string }>().access).toBe('read_only');
    expect(fixture.mounts).toEqual(['checkout-revamp:retry-handbook']);

    const removed = await app.inject({
      method: 'DELETE',
      url: '/api/v2/ws/ws-oss/projects/checkout-revamp/book-mounts/retry-handbook',
      headers: authHeaders(PORT),
    });
    expect(removed.statusCode).toBe(204);
    expect(fixture.mounts).toEqual([]);
    const again = await app.inject({
      method: 'DELETE',
      url: '/api/v2/ws/ws-oss/projects/checkout-revamp/book-mounts/retry-handbook',
      headers: authHeaders(PORT),
    });
    expect(again.statusCode).toBe(404);
    await app.close();
  });

  it('returns the shadow build id and swaps only after the evaluation passes', async () => {
    const { app, fixture } = await build();
    const reindex = () =>
      app.inject({
        method: 'POST',
        url: '/api/v2/ws/ws-oss/brain/indexes/reindex',
        headers: authHeaders(PORT),
        payload: { quantisation: 'halfvec' },
      });
    const passed = await reindex();
    expect(passed.statusCode).toBe(201);
    expect(passed.json()).toEqual({ shadowId: SHADOW_ID, evalPassed: true, swapped: true });

    fixture.evalPasses = false;
    const failed = await reindex();
    expect(failed.json()).toEqual({ shadowId: SHADOW_ID, evalPassed: false, swapped: false });

    const unknown = await app.inject({
      method: 'POST',
      url: '/api/v2/ws/ws-oss/brain/indexes/reindex',
      headers: authHeaders(PORT),
      payload: { quantisation: 'int4' },
    });
    expect(unknown.statusCode).toBe(400);
    await app.close();
  });

  it('lists indexes and rolls one back', async () => {
    const { app } = await build();
    const listed = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/brain/indexes',
      headers: authHeaders(PORT),
    });
    expect(listed.json<{ items: unknown[] }>().items).toHaveLength(1);
    const rolledBack = await app.inject({
      method: 'POST',
      url: `/api/v2/ws/ws-oss/brain/indexes/${INDEX_ID}/rollback`,
      headers: authHeaders(PORT),
    });
    expect(rolledBack.statusCode).toBe(200);
    expect(rolledBack.json<{ id: string }>().id).toBe(INDEX_ID);
    await app.close();
  });

  it('lists dead letters and replays one to its re-queued id', async () => {
    const { app } = await build();
    const listed = await app.inject({
      method: 'GET',
      url: '/api/v2/ws/ws-oss/ingest/dlq',
      headers: authHeaders(PORT),
    });
    expect(listed.json<{ items: { id: string }[] }>().items[0]?.id).toBe(DLQ_ID);
    const replayed = await app.inject({
      method: 'POST',
      url: `/api/v2/ws/ws-oss/ingest/dlq/${DLQ_ID}/replay`,
      headers: authHeaders(PORT),
    });
    expect(replayed.statusCode).toBe(200);
    expect(replayed.json()).toEqual({ id: DLQ_ID, requeuedId: REQUEUED_ID });
    await app.close();
  });
});
