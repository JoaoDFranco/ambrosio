// SPDX-License-Identifier: Apache-2.0
/**
 * PostgreSQL library books and their project mounts. Books are written on the review pool as
 * compare-and-set updates of `current_rev`: a write names the revision it read and fails with
 * `conflict` when the stored revision moved. The stored content hash is re-derived from the tree
 * before every write, so a book can never be saved under a hash that does not describe it. Reads
 * run on any pool that may read the library tables. A mount only references a book; a null pin
 * follows the latest revision.
 */

import type { Tx } from '@ambrosio/app-kit';
import type {
  BookMount,
  LibraryBookFilter,
  LibraryBookRepository,
  LibraryBookRow,
  LibraryBookWrite,
} from '@ambrosio/app-knowledge';
import {
  bookAstHash,
  validateBookAst,
  type BookKind,
  type BookShelf,
} from '@ambrosio/book-compiler';
import {
  appError,
  assertNever,
  clampLimit,
  err,
  ok,
  type Page,
  type Result,
} from '@ambrosio/kernel';
import { sql } from 'kysely';

import { txOf } from '../unit-of-work.js';
import { isUuid, requireWorkspace } from './knowledge-rows.js';
import {
  cursorText,
  decodePageCursor,
  errOf,
  isoOf,
  jsonbOf,
  pageOf,
} from './repository-support.js';

type BookDbRow = {
  id: string;
  workspace_id: string;
  slug: string;
  title: string;
  shelf: string;
  collections: string[];
  tags: string[];
  book_kind: string;
  ast_json: unknown;
  ast_sha256: string;
  current_rev: number;
  updated_at: Date | string;
};

const BOOK_COLUMNS = sql`
  b.id, b.workspace_id, b.slug, b.title, b.shelf, b.collections, b.tags, b.book_kind, b.ast_json,
  b.ast_sha256, b.current_rev, b.updated_at
`;

function bookFromRow(row: BookDbRow): Result<LibraryBookRow> {
  const ast = validateBookAst(row.ast_json);
  if (!ast.ok) {
    return err(appError('schema_mismatch', 'stored book does not match the book schema'));
  }
  return ok({
    id: row.id,
    workspaceId: row.workspace_id,
    slug: row.slug,
    title: row.title,
    shelf: row.shelf as BookShelf,
    collections: row.collections,
    tags: row.tags,
    bookKind: ast.value.frontmatter.book_kind,
    ast: ast.value,
    astSha256: row.ast_sha256,
    currentRev: row.current_rev,
    updatedAt: isoOf(row.updated_at),
  });
}

/**
 * The stored kind column is coarser than the tree's kind, which stays authoritative inside the
 * tree: kinds without a stored equivalent share the closest one and reads take the kind from the
 * tree.
 */
function storedKind(kind: BookKind): string {
  switch (kind) {
    case 'study':
      return 'study-book';
    case 'transfer':
      return 'transfer-book';
    case 'spec':
      return 'spec';
    case 'explainer':
      return 'explainer';
    case 'reference':
    case 'runbook':
    case 'rubric':
      return 'handbook';
    default:
      return assertNever(kind);
  }
}

const REVISION_CONFLICT = 'the book changed since it was read';

export class PgLibraryBooksRepository implements LibraryBookRepository {
  async get(tx: Tx, workspaceId: string, id: string): Promise<Result<LibraryBookRow | null>> {
    const workspace = requireWorkspace(workspaceId);
    if (!workspace.ok) {
      return workspace;
    }
    if (!isUuid(id)) {
      return ok(null);
    }
    try {
      const result = await sql<BookDbRow>`
        SELECT ${BOOK_COLUMNS} FROM brain.library_book b
        WHERE b.workspace_id = ${workspaceId}::uuid AND b.id = ${id}::uuid
      `.execute(txOf(tx));
      const row = result.rows[0];
      return row === undefined ? ok(null) : bookFromRow(row);
    } catch (error) {
      return errOf(error);
    }
  }

  async getBySlug(
    tx: Tx,
    workspaceId: string,
    slug: string,
  ): Promise<Result<LibraryBookRow | null>> {
    const workspace = requireWorkspace(workspaceId);
    if (!workspace.ok) {
      return workspace;
    }
    try {
      const result = await sql<BookDbRow>`
        SELECT ${BOOK_COLUMNS} FROM brain.library_book b
        WHERE b.workspace_id = ${workspaceId}::uuid AND b.slug = ${slug}
      `.execute(txOf(tx));
      const row = result.rows[0];
      return row === undefined ? ok(null) : bookFromRow(row);
    } catch (error) {
      return errOf(error);
    }
  }

  async upsert(
    tx: Tx,
    workspaceId: string,
    book: LibraryBookWrite,
    expectedRev: number,
  ): Promise<Result<{ rev: number }>> {
    const workspace = requireWorkspace(workspaceId);
    if (!workspace.ok) {
      return workspace;
    }
    if (!Number.isInteger(expectedRev) || expectedRev < 0) {
      return err(appError('validation_failed', 'expectedRev must be a non-negative whole number'));
    }
    if (book.workspaceId !== workspaceId || !isUuid(book.id)) {
      return err(appError('validation_failed', 'the book must belong to the workspace'));
    }
    if (bookAstHash(book.ast) !== book.astSha256) {
      return err(appError('validation_failed', 'the book hash does not describe its content'));
    }
    const ast = jsonbOf<unknown>(book.ast);
    if (!ast.ok) {
      return ast;
    }
    const nextRev = expectedRev + 1;
    try {
      const db = txOf(tx);
      if (expectedRev === 0) {
        const created = await sql<{ current_rev: number }>`
          INSERT INTO brain.library_book (
            id, workspace_id, slug, title, book_kind, shelf, collections, tags, ast_json,
            ast_sha256, current_rev, updated_at
          ) VALUES (
            ${book.id}::uuid, ${workspaceId}::uuid, ${book.slug}, ${book.title}, ${storedKind(book.bookKind)},
            ${book.shelf}, ${[...book.collections]}::text[], ${[...book.tags]}::text[], ${ast.value},
            ${book.astSha256}, ${nextRev}, ${book.updatedAt}::timestamptz
          )
          ON CONFLICT (workspace_id, slug) DO NOTHING
          RETURNING current_rev
        `.execute(db);
        return created.rows[0] === undefined
          ? err(appError('conflict', REVISION_CONFLICT, { reason: 'revision_conflict' }))
          : ok({ rev: nextRev });
      }
      const updated = await sql<{ current_rev: number }>`
        UPDATE brain.library_book
        SET title = ${book.title}, shelf = ${book.shelf}, collections = ${[...book.collections]}::text[],
            tags = ${[...book.tags]}::text[], ast_json = ${ast.value}, ast_sha256 = ${book.astSha256},
            current_rev = ${nextRev}, updated_at = ${book.updatedAt}::timestamptz
        WHERE workspace_id = ${workspaceId}::uuid
          AND slug = ${book.slug}
          AND book_kind = ${storedKind(book.bookKind)}
          AND current_rev = ${expectedRev}
        RETURNING current_rev
      `.execute(db);
      return updated.rows[0] === undefined
        ? err(appError('conflict', REVISION_CONFLICT, { reason: 'revision_conflict' }))
        : ok({ rev: nextRev });
    } catch (error) {
      return errOf(error);
    }
  }

  async list(
    tx: Tx,
    workspaceId: string,
    filter: LibraryBookFilter,
  ): Promise<Result<Page<LibraryBookRow>>> {
    const workspace = requireWorkspace(workspaceId);
    if (!workspace.ok) {
      return workspace;
    }
    const position = decodePageCursor(filter.cursor);
    if (!position.ok) {
      return position;
    }
    let after: string | null = null;
    if (position.value !== null) {
      const slug = cursorText(position.value, 'slug');
      if (!slug.ok) {
        return slug;
      }
      after = slug.value;
    }
    const limit = clampLimit(filter.limit);
    const tagFilters = [...(filter.tags ?? [])];
    try {
      const result = await sql<BookDbRow>`
        SELECT ${BOOK_COLUMNS}
        FROM brain.library_book b
        WHERE b.workspace_id = ${workspaceId}::uuid
          AND (${filter.shelf ?? null}::text IS NULL OR b.shelf = ${filter.shelf ?? null})
          AND (${filter.collection ?? null}::text IS NULL
               OR ${filter.collection ?? null} = ANY (b.collections))
          AND (${after}::text IS NULL OR b.slug > ${after})
          AND NOT EXISTS (
            SELECT 1
            FROM unnest(${tagFilters}::text[]) AS wanted(tag)
            WHERE NOT EXISTS (
              SELECT 1
              FROM unnest(b.tags) AS held(tag)
              WHERE held.tag = wanted.tag
                 OR (right(wanted.tag, 1) = ':' AND left(held.tag, length(wanted.tag)) = wanted.tag)
            )
          )
        ORDER BY b.slug
        LIMIT ${limit + 1}::int
      `.execute(txOf(tx));
      const books: LibraryBookRow[] = [];
      for (const row of result.rows) {
        const mapped = bookFromRow(row);
        if (!mapped.ok) {
          return mapped;
        }
        books.push(mapped.value);
      }
      return ok(
        pageOf(
          books,
          limit,
          (book) => book,
          (book) => ({ slug: book.slug }),
        ),
      );
    } catch (error) {
      return errOf(error);
    }
  }

  async mount(tx: Tx, workspaceId: string, mount: BookMount): Promise<Result<void>> {
    const workspace = requireWorkspace(workspaceId);
    if (!workspace.ok) {
      return workspace;
    }
    if (!isUuid(mount.projectId) || !isUuid(mount.bookId)) {
      return err(appError('validation_failed', 'a mount needs project and book UUIDs'));
    }
    if (mount.pinnedRev !== null && (!Number.isInteger(mount.pinnedRev) || mount.pinnedRev < 1)) {
      return err(
        appError('validation_failed', 'a pinned revision must be a positive whole number'),
      );
    }
    try {
      const db = txOf(tx);
      const book = await sql<{ current_rev: number }>`
        SELECT current_rev FROM brain.library_book
        WHERE id = ${mount.bookId}::uuid AND workspace_id = ${workspaceId}::uuid
      `.execute(db);
      const stored = book.rows[0];
      if (stored === undefined) {
        return err(appError('not_found', 'the book does not exist in the workspace'));
      }
      if (mount.pinnedRev !== null && mount.pinnedRev > stored.current_rev) {
        return err(appError('validation_failed', 'the pinned revision does not exist yet'));
      }
      await sql`
        INSERT INTO brain.project_book_mount (project_id, book_id, pinned_rev)
        VALUES (${mount.projectId}::uuid, ${mount.bookId}::uuid, ${mount.pinnedRev}::int)
        ON CONFLICT (project_id, book_id) DO UPDATE SET pinned_rev = EXCLUDED.pinned_rev
      `.execute(db);
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  async unmount(
    tx: Tx,
    workspaceId: string,
    projectId: string,
    bookId: string,
  ): Promise<Result<void>> {
    const workspace = requireWorkspace(workspaceId);
    if (!workspace.ok) {
      return workspace;
    }
    if (!isUuid(projectId) || !isUuid(bookId)) {
      return err(appError('validation_failed', 'an unmount needs project and book UUIDs'));
    }
    try {
      await sql`
        DELETE FROM brain.project_book_mount m
        USING brain.library_book b
        WHERE m.project_id = ${projectId}::uuid
          AND m.book_id = ${bookId}::uuid
          AND b.id = m.book_id
          AND b.workspace_id = ${workspaceId}::uuid
      `.execute(txOf(tx));
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  async mountsForProject(
    tx: Tx,
    workspaceId: string,
    projectId: string,
  ): Promise<Result<readonly BookMount[]>> {
    const workspace = requireWorkspace(workspaceId);
    if (!workspace.ok) {
      return workspace;
    }
    if (!isUuid(projectId)) {
      return ok([]);
    }
    try {
      const result = await sql<{
        project_id: string;
        book_id: string;
        slug: string;
        pinned_rev: number | null;
      }>`
        SELECT m.project_id, m.book_id, b.slug, m.pinned_rev
        FROM brain.project_book_mount m
        JOIN brain.library_book b ON b.id = m.book_id
        WHERE m.project_id = ${projectId}::uuid AND b.workspace_id = ${workspaceId}::uuid
        ORDER BY b.slug
      `.execute(txOf(tx));
      return ok(
        result.rows.map((row) => ({
          projectId: row.project_id,
          bookId: row.book_id,
          slug: row.slug,
          pinnedRev: row.pinned_rev,
        })),
      );
    } catch (error) {
      return errOf(error);
    }
  }
}
