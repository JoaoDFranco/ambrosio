// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from 'node:crypto';

import type { Tx } from '@ambrosio/app-kit';
import type { LibraryBookWrite } from '@ambrosio/app-knowledge';
import { bookAstHash, type BookAst, type BookKind, type BookShelf } from '@ambrosio/book-compiler';
import { beforeAll, describe, expect, it } from 'vitest';

import { PgLibraryBooksRepository } from './library-books-repo.js';
import { seedWorkspace } from './knowledge-db-test.js';
import {
  databaseTestsConfigured,
  ensureFixtureRows,
  FIXTURE_PROJECT_ID,
  rolledBackAs,
  setLocalRole,
} from './repository-db-test.js';

const NO_TX = { __brand: 'Tx' } as unknown as Tx;

type BookOptions = {
  readonly shelf?: BookShelf;
  readonly kind?: BookKind;
  readonly collections?: readonly string[];
  readonly tags?: readonly string[];
  readonly rev?: number;
  readonly text?: string;
};

function bookWrite(workspaceId: string, slug: string, options: BookOptions = {}): LibraryBookWrite {
  const shelf = options.shelf ?? 'Runbooks & Ops';
  const kind = options.kind ?? 'runbook';
  const collections = options.collections ?? [];
  const tags = options.tags ?? [];
  const ast: BookAst = {
    kind: 'book',
    frontmatter: {
      slug,
      title: `Book ${slug}`,
      shelf,
      collections: [...collections],
      tags: [...tags],
      book_kind: kind,
      current_rev: options.rev ?? 1,
    },
    children: [
      {
        kind: 'chapter',
        title: 'Overview',
        children: [
          {
            kind: 'paragraph',
            children: [{ kind: 'text', value: options.text ?? 'Refunds above 100 need review.' }],
          },
        ],
      },
    ],
  };
  return {
    id: randomUUID(),
    workspaceId,
    slug,
    title: `Book ${slug}`,
    shelf,
    collections,
    tags,
    bookKind: kind,
    ast,
    astSha256: bookAstHash(ast),
    updatedAt: '2026-06-01T10:00:00.000Z',
  };
}

describe('PgLibraryBooksRepository argument checks', () => {
  const books = new PgLibraryBooksRepository();

  it('refuses a book whose hash does not describe its content', async () => {
    const workspaceId = randomUUID();
    const write = { ...bookWrite(workspaceId, 'bad-hash'), astSha256: 'f'.repeat(64) };
    const result = await books.upsert(NO_TX, workspaceId, write, 0);
    expect(!result.ok && result.error.code).toBe('validation_failed');
  });

  it('refuses a negative expected revision', async () => {
    const workspaceId = randomUUID();
    const result = await books.upsert(NO_TX, workspaceId, bookWrite(workspaceId, 'neg'), -1);
    expect(!result.ok && result.error.code).toBe('validation_failed');
  });
});

describe.skipIf(!databaseTestsConfigured())('PgLibraryBooksRepository', () => {
  const books = new PgLibraryBooksRepository();

  beforeAll(ensureFixtureRows);

  it('creates a book at revision one and reads it back by id and slug', async () => {
    const outcome = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'library');
      await setLocalRole(tx, 'review');
      const write = bookWrite(workspaceId, 'refund-runbook', {
        tags: ['team:billing'],
        kind: 'runbook',
      });
      const created = await books.upsert(tx, workspaceId, write, 0);
      const byId = await books.get(tx, workspaceId, write.id);
      const bySlug = await books.getBySlug(tx, workspaceId, 'refund-runbook');
      const missing = await books.getBySlug(tx, workspaceId, 'nothing');
      return { created, byId, bySlug, missing, write };
    });
    expect(outcome.created.ok && outcome.created.value.rev).toBe(1);
    expect(outcome.byId.ok && outcome.byId.value?.currentRev).toBe(1);
    expect(outcome.byId.ok && outcome.byId.value?.astSha256).toBe(outcome.write.astSha256);
    expect(outcome.byId.ok && outcome.byId.value?.bookKind).toBe('runbook');
    expect(outcome.bySlug.ok && outcome.bySlug.value?.id).toBe(outcome.write.id);
    expect(outcome.missing.ok && outcome.missing.value).toBeNull();
  });

  it('refuses a second create of the same slug and a stale revision update', async () => {
    const outcome = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'library');
      await setLocalRole(tx, 'review');
      await books.upsert(tx, workspaceId, bookWrite(workspaceId, 'cas-book'), 0);
      const duplicate = await books.upsert(tx, workspaceId, bookWrite(workspaceId, 'cas-book'), 0);
      const second = await books.upsert(
        tx,
        workspaceId,
        bookWrite(workspaceId, 'cas-book', { rev: 2, text: 'Second draft.' }),
        1,
      );
      const stale = await books.upsert(
        tx,
        workspaceId,
        bookWrite(workspaceId, 'cas-book', { rev: 2, text: 'Competing draft.' }),
        1,
      );
      const stored = await books.getBySlug(tx, workspaceId, 'cas-book');
      return { duplicate, second, stale, stored };
    });
    expect(!outcome.duplicate.ok && outcome.duplicate.error.code).toBe('conflict');
    expect(outcome.second.ok && outcome.second.value.rev).toBe(2);
    expect(!outcome.stale.ok && outcome.stale.error.code).toBe('conflict');
    expect(outcome.stored.ok && outcome.stored.value?.currentRev).toBe(2);
  });

  it('lets exactly one of two writers holding the same revision win', async () => {
    const outcome = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'library');
      await setLocalRole(tx, 'review');
      await books.upsert(tx, workspaceId, bookWrite(workspaceId, 'race-book'), 0);
      const results = await Promise.all([
        books.upsert(
          tx,
          workspaceId,
          bookWrite(workspaceId, 'race-book', { rev: 2, text: 'A' }),
          1,
        ),
        books.upsert(
          tx,
          workspaceId,
          bookWrite(workspaceId, 'race-book', { rev: 2, text: 'B' }),
          1,
        ),
      ]);
      return results.map((result) => result.ok);
    });
    expect(outcome.filter(Boolean)).toHaveLength(1);
  });

  it('filters by shelf, collection and tag prefix and pages by slug', async () => {
    const outcome = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'library');
      const other = await seedWorkspace(tx, 'library-other');
      await setLocalRole(tx, 'review');
      await books.upsert(
        tx,
        workspaceId,
        bookWrite(workspaceId, 'alpha', {
          collections: ['payments'],
          tags: ['team:billing', 'level-1'],
        }),
        0,
      );
      await books.upsert(
        tx,
        workspaceId,
        bookWrite(workspaceId, 'beta', {
          shelf: 'Study & Mastery',
          kind: 'study',
          tags: ['team:search'],
        }),
        0,
      );
      await books.upsert(
        tx,
        workspaceId,
        bookWrite(workspaceId, 'gamma', { collections: ['payments'] }),
        0,
      );
      const shelf = await books.list(tx, workspaceId, { shelf: 'Study & Mastery', limit: 10 });
      const collection = await books.list(tx, workspaceId, { collection: 'payments', limit: 10 });
      const prefix = await books.list(tx, workspaceId, { tags: ['team:'], limit: 10 });
      const exact = await books.list(tx, workspaceId, {
        tags: ['team:billing', 'level-1'],
        limit: 10,
      });
      const firstPage = await books.list(tx, workspaceId, { limit: 2 });
      const secondPage =
        firstPage.ok && typeof firstPage.value.nextCursor === 'string'
          ? await books.list(tx, workspaceId, { limit: 2, cursor: firstPage.value.nextCursor })
          : null;
      const foreign = await books.list(tx, other, { limit: 10 });
      return { shelf, collection, prefix, exact, firstPage, secondPage, foreign };
    });
    const slugs = (page: typeof outcome.shelf): string[] =>
      page.ok ? page.value.items.map((book) => book.slug) : [];
    expect(slugs(outcome.shelf)).toEqual(['beta']);
    expect(slugs(outcome.collection)).toEqual(['alpha', 'gamma']);
    expect(slugs(outcome.prefix)).toEqual(['alpha', 'beta']);
    expect(slugs(outcome.exact)).toEqual(['alpha']);
    expect(slugs(outcome.firstPage)).toEqual(['alpha', 'beta']);
    expect(
      outcome.secondPage?.ok && outcome.secondPage.value.items.map((book) => book.slug),
    ).toEqual(['gamma']);
    expect(slugs(outcome.foreign)).toEqual([]);
  });

  it('mounts, repins, lists and removes a project mount', async () => {
    const outcome = await rolledBackAs('owner', async (tx) => {
      const workspaceId = await seedWorkspace(tx, 'library');
      const write = bookWrite(workspaceId, 'mounted');
      await books.upsert(tx, workspaceId, write, 0);
      const mount = {
        projectId: FIXTURE_PROJECT_ID,
        bookId: write.id,
        slug: 'mounted',
        pinnedRev: null,
      };
      const mounted = await books.mount(tx, workspaceId, mount);
      const repinned = await books.mount(tx, workspaceId, { ...mount, pinnedRev: 1 });
      const beyond = await books.mount(tx, workspaceId, { ...mount, pinnedRev: 5 });
      const listed = await books.mountsForProject(tx, workspaceId, FIXTURE_PROJECT_ID);
      const unknown = await books.mount(tx, workspaceId, { ...mount, bookId: randomUUID() });
      const removed = await books.unmount(tx, workspaceId, FIXTURE_PROJECT_ID, write.id);
      const after = await books.mountsForProject(tx, workspaceId, FIXTURE_PROJECT_ID);
      return { mounted, repinned, beyond, listed, unknown, removed, after };
    });
    expect(outcome.mounted.ok && outcome.repinned.ok).toBe(true);
    expect(!outcome.beyond.ok && outcome.beyond.error.code).toBe('validation_failed');
    expect(outcome.listed.ok && outcome.listed.value).toEqual([
      expect.objectContaining({ slug: 'mounted', pinnedRev: 1 }),
    ]);
    expect(!outcome.unknown.ok && outcome.unknown.error.code).toBe('not_found');
    expect(outcome.removed.ok).toBe(true);
    expect(outcome.after.ok && outcome.after.value).toEqual([]);
  });
});
