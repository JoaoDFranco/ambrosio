// SPDX-License-Identifier: Apache-2.0
// Library service: shelves, collections, tags, computed facets and reference-only project mounts
// over book trees whose Markdown round trip is verified on every save.

import type { AppDeps, Tx, UseCaseContext } from '@ambrosio/app-kit';
import {
  BOOK_KINDS,
  BOOK_SHELVES,
  bookAstHash,
  compileBookToMarkdown,
  parseHtmlToBook,
  parseMarkdownToBook,
  verifyBookRoundTrip,
  type Block,
  type BookAst,
  type BookKind,
  type BookShelf,
  type Inline,
} from '@ambrosio/book-compiler';
import {
  assembleTopicPage,
  CLASSIFICATION_RANK,
  effectiveClassification,
  type KnowledgeUnit,
  type KuRevision,
  type TopicPage,
} from '@ambrosio/domain-knowledge';
import {
  appError,
  clampLimit,
  decodeCursor,
  err,
  ok,
  sha256Hex,
  type AppError,
  type Page,
  type Result,
} from '@ambrosio/kernel';
import type { Classification } from '@ambrosio/schemas';

import type {
  BookFacets,
  BookMount,
  LibraryBookRow,
  LibraryPorts,
  TopicSource,
  UnitEvidenceClassification,
} from './ports/claims';
import { runOrRollback } from './tx-abort';

export const LIBRARY_SHELVES = [
  'Architecture & Systems',
  'Study & Mastery',
  'Data & Schemas',
  'Runbooks & Ops',
  'Interviews & Rubrics',
  'Specifications & RFCs',
] as const satisfies readonly BookShelf[];

export type Shelf = BookShelf;

const TAG_PATTERN = /^[a-z0-9-]+:[a-z0-9-./]+$/;
const SLUG_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const TOPIC_TEMPLATE_VERSION = 'topic-view@1';

export type LibraryBookSummary = {
  readonly slug: string;
  readonly title: string;
  readonly shelf: Shelf;
  readonly collections: readonly string[];
  readonly tags: readonly string[];
  readonly bookKind: BookKind;
  readonly rev: number;
  readonly facets: BookFacets;
};

export type LibraryBookView = LibraryBookSummary & {
  readonly ast: BookAst;
  readonly astSha256: string;
};

export type LibraryListFilter = {
  readonly shelf?: Shelf;
  readonly collection?: string;
  readonly tags?: readonly string[];
  readonly facets?: Partial<BookFacets>;
  readonly cursor?: string;
  readonly limit?: number;
};

export type LibrarySaveInput = {
  readonly slug: string;
  readonly shelf: Shelf;
  readonly collections: readonly string[];
  readonly tags: readonly string[];
  readonly bookKind: BookKind;
  readonly ast: BookAst;
  readonly expectedRev: number;
};

/** A read-only page computed from units; it is never stored or edited. */
export type TopicView = {
  readonly page: TopicPage;
  readonly relations: TopicSource['relations'];
  readonly backlinks: TopicSource['backlinks'];
};

function citedKeysInInlines(inlines: readonly Inline[], into: Set<string>): void {
  for (const inline of inlines) {
    switch (inline.kind) {
      case 'cite':
        into.add(inline.unitKey);
        break;
      case 'emphasis':
      case 'strong':
      case 'link':
        citedKeysInInlines(inline.children, into);
        break;
      case 'text':
      case 'code':
        break;
    }
  }
}

function citedKeysInBlocks(blocks: readonly Block[], into: Set<string>): void {
  for (const block of blocks) {
    switch (block.kind) {
      case 'claim_cite':
        into.add(block.unitKey);
        break;
      case 'heading':
      case 'paragraph':
        citedKeysInInlines(block.children, into);
        break;
      case 'list':
        for (const item of block.items) {
          citedKeysInInlines(item, into);
        }
        break;
      case 'table':
        for (const cell of block.header) {
          citedKeysInInlines(cell, into);
        }
        for (const row of block.rows) {
          for (const cell of row) {
            citedKeysInInlines(cell, into);
          }
        }
        break;
      case 'callout':
      case 'tier_block':
        citedKeysInBlocks(block.children, into);
        break;
      case 'code_block':
      case 'qa_thread':
      case 'quiz_card':
        break;
    }
  }
}

/** Unit keys a book cites, deduplicated and sorted. */
export function citedUnitKeys(ast: BookAst): readonly string[] {
  const keys = new Set<string>();
  for (const chapter of ast.children) {
    citedKeysInBlocks(chapter.children, keys);
  }
  return [...keys].sort();
}

function includesAll(have: readonly string[], want: readonly string[] | undefined): boolean {
  return want === undefined || want.every((value) => have.includes(value));
}

function validateSaveInput(input: LibrarySaveInput): Result<void> {
  if (!SLUG_PATTERN.test(input.slug)) {
    return err(
      appError('validation_failed', 'the slug must be lower-case words joined by hyphens'),
    );
  }
  if (!(BOOK_SHELVES as readonly string[]).includes(input.shelf)) {
    return err(appError('validation_failed', 'unknown shelf'));
  }
  if (!(BOOK_KINDS as readonly string[]).includes(input.bookKind)) {
    return err(appError('validation_failed', 'unknown book kind'));
  }
  const badTag = input.tags.find((tag) => !TAG_PATTERN.test(tag));
  if (badTag !== undefined) {
    return err(
      appError('validation_failed', 'a tag must look like namespace:value', { tag: badTag }),
    );
  }
  if (new Set(input.tags).size !== input.tags.length) {
    return err(appError('validation_failed', 'tags must not repeat'));
  }
  if (input.collections.some((name) => name.length === 0)) {
    return err(appError('validation_failed', 'a collection name must not be empty'));
  }
  if (new Set(input.collections).size !== input.collections.length) {
    return err(appError('validation_failed', 'collections must not repeat'));
  }
  if (!Number.isInteger(input.expectedRev) || input.expectedRev < 0) {
    return err(
      appError('validation_failed', 'the expected revision must be a non-negative integer'),
    );
  }
  return ok(undefined);
}

export class LibraryService {
  private readonly deps: AppDeps;
  private readonly ports: LibraryPorts;

  constructor(deps: AppDeps, ports: LibraryPorts) {
    this.deps = deps;
    this.ports = ports;
  }

  async list(
    ctx: UseCaseContext,
    filter: LibraryListFilter,
  ): Promise<Result<Page<LibraryBookSummary>>> {
    if (filter.cursor !== undefined) {
      const decoded = decodeCursor(filter.cursor);
      if (!decoded.ok) {
        return decoded;
      }
    }
    return this.deps.uow.read(async (tx) => {
      const page = await this.ports.books.list(tx, ctx.workspaceId, {
        ...(filter.shelf !== undefined ? { shelf: filter.shelf } : {}),
        ...(filter.collection !== undefined ? { collection: filter.collection } : {}),
        ...(filter.tags !== undefined ? { tags: filter.tags } : {}),
        ...(filter.cursor !== undefined ? { cursor: filter.cursor } : {}),
        limit: clampLimit(filter.limit),
      });
      if (!page.ok) {
        return page;
      }
      const items: LibraryBookSummary[] = [];
      for (const row of page.value.items) {
        const facets = await this.facetsOf(tx, ctx.workspaceId, row.ast);
        if (!facets.ok) {
          return facets;
        }
        if (
          !includesAll(facets.value.flavours, filter.facets?.flavours) ||
          !includesAll(facets.value.domains, filter.facets?.domains)
        ) {
          continue;
        }
        items.push(summaryOf(row, facets.value));
      }
      return ok({ items, nextCursor: page.value.nextCursor });
    });
  }

  async get(ctx: UseCaseContext, slug: string): Promise<Result<LibraryBookView>> {
    return this.deps.uow.read(async (tx) => {
      const row = await this.ports.books.getBySlug(tx, ctx.workspaceId, slug);
      if (!row.ok) {
        return row;
      }
      if (row.value === null) {
        return err(appError('not_found', 'book not found'));
      }
      const facets = await this.facetsOf(tx, ctx.workspaceId, row.value.ast);
      if (!facets.ok) {
        return facets;
      }
      return ok({
        ...summaryOf(row.value, facets.value),
        ast: row.value.ast,
        astSha256: row.value.astSha256,
      });
    });
  }

  async save(
    ctx: UseCaseContext,
    input: LibrarySaveInput,
  ): Promise<Result<{ rev: number; astSha256: string }>> {
    const valid = validateSaveInput(input);
    if (!valid.ok) {
      return valid;
    }
    const ast: BookAst = {
      ...input.ast,
      frontmatter: {
        ...input.ast.frontmatter,
        slug: input.slug,
        shelf: input.shelf,
        collections: [...input.collections],
        tags: [...input.tags],
        book_kind: input.bookKind,
        current_rev: input.expectedRev + 1,
      },
    };
    const verified = verifyBookRoundTrip(ast);
    if (!verified.ok) {
      return verified;
    }
    const astSha256 = bookAstHash(ast);
    return runOrRollback(this.deps.uow, async (tx) => {
      const existing = await this.ports.books.getBySlug(tx, ctx.workspaceId, input.slug);
      if (!existing.ok) {
        return existing;
      }
      const written = await this.ports.books.upsert(
        tx,
        ctx.workspaceId,
        {
          id: existing.value?.id ?? this.deps.ids.next(),
          workspaceId: ctx.workspaceId,
          slug: input.slug,
          title: ast.frontmatter.title,
          shelf: input.shelf,
          collections: input.collections,
          tags: input.tags,
          bookKind: input.bookKind,
          ast,
          astSha256,
          updatedAt: this.deps.clock.now().toISOString(),
        },
        input.expectedRev,
      );
      if (!written.ok) {
        return written;
      }
      return ok({ rev: written.value.rev, astSha256 });
    });
  }

  async importDocument(
    ctx: UseCaseContext,
    input: { readonly format: 'md' | 'html'; readonly text: string; readonly shelf: Shelf },
  ): Promise<Result<{ slug: string; rev: number }>> {
    let parsed: Result<BookAst, AppError>;
    switch (input.format) {
      case 'md':
        parsed = parseMarkdownToBook(input.text);
        break;
      case 'html':
        parsed = parseHtmlToBook(input.text);
        break;
    }
    if (!parsed.ok) {
      return parsed;
    }
    const { frontmatter } = parsed.value;
    const exists = await this.deps.uow.read((tx) =>
      this.ports.books.getBySlug(tx, ctx.workspaceId, frontmatter.slug),
    );
    if (!exists.ok) {
      return exists;
    }
    if (exists.value !== null) {
      return err(appError('conflict', 'a book with this slug already exists'));
    }
    const saved = await this.save(ctx, {
      slug: frontmatter.slug,
      shelf: input.shelf,
      collections: frontmatter.collections,
      tags: frontmatter.tags,
      bookKind: frontmatter.book_kind,
      ast: parsed.value,
      expectedRev: 0,
    });
    if (!saved.ok) {
      return saved;
    }
    return ok({ slug: frontmatter.slug, rev: saved.value.rev });
  }

  async exportDocument(
    ctx: UseCaseContext,
    input: { readonly slug: string; readonly format: 'md' | 'html' },
  ): Promise<Result<{ text: string; sha256: string }>> {
    const book = await this.get(ctx, input.slug);
    if (!book.ok) {
      return book;
    }
    let text: string;
    switch (input.format) {
      case 'md':
        text = compileBookToMarkdown(book.value.ast);
        break;
      case 'html': {
        const rendered = this.ports.renderer.render(book.value.ast, { csp: 'reader' });
        if (!rendered.ok) {
          return rendered;
        }
        text = rendered.value;
        break;
      }
    }
    return ok({ text, sha256: sha256Hex(text) });
  }

  async mount(
    ctx: UseCaseContext,
    input: { readonly projectId: string; readonly slug: string; readonly pinnedRev: number | null },
  ): Promise<Result<void>> {
    if (input.projectId.length === 0) {
      return err(appError('validation_failed', 'a mount needs a project'));
    }
    return runOrRollback(this.deps.uow, async (tx) => {
      const row = await this.ports.books.getBySlug(tx, ctx.workspaceId, input.slug);
      if (!row.ok) {
        return row;
      }
      if (row.value === null) {
        return err(appError('not_found', 'book not found'));
      }
      if (
        input.pinnedRev !== null &&
        (!Number.isInteger(input.pinnedRev) ||
          input.pinnedRev < 1 ||
          input.pinnedRev > row.value.currentRev)
      ) {
        return err(appError('validation_failed', 'the pinned revision does not exist'));
      }
      const mount: BookMount = {
        projectId: input.projectId,
        bookId: row.value.id,
        slug: row.value.slug,
        pinnedRev: input.pinnedRev,
      };
      return this.ports.books.mount(tx, ctx.workspaceId, mount);
    });
  }

  async unmount(
    ctx: UseCaseContext,
    input: { readonly projectId: string; readonly slug: string },
  ): Promise<Result<void>> {
    return runOrRollback(this.deps.uow, async (tx) => {
      const row = await this.ports.books.getBySlug(tx, ctx.workspaceId, input.slug);
      if (!row.ok) {
        return row;
      }
      if (row.value === null) {
        return err(appError('not_found', 'book not found'));
      }
      return this.ports.books.unmount(tx, ctx.workspaceId, input.projectId, row.value.id);
    });
  }

  async topic(ctx: UseCaseContext, key: string): Promise<Result<TopicView>> {
    return this.deps.uow.read(async (tx) => {
      const source = await this.ports.topics.load(tx, ctx.workspaceId, key);
      if (!source.ok) {
        return source;
      }
      if (source.value === null) {
        return err(appError('not_found', 'topic not found'));
      }
      const inWorkspace = source.value.units.filter(
        ({ unit }) => unit.workspaceId === ctx.workspaceId,
      );
      const servable = await this.servableUnits(
        tx,
        ctx.workspaceId,
        inWorkspace.map(({ unit }) => unit),
      );
      if (!servable.ok) {
        return servable;
      }
      const servableIds = new Set(servable.value.map((unit) => unit.id));
      const visible = inWorkspace.filter(({ unit }) => servableIds.has(unit.id));
      const revisions = new Map<string, KuRevision>(
        visible.map(({ unit, revision }) => [unit.id, revision]),
      );
      const page = assembleTopicPage({
        key,
        workspaceId: ctx.workspaceId,
        title: source.value.title,
        units: visible.map(({ unit }) => unit),
        revisions,
        templateVersion: TOPIC_TEMPLATE_VERSION,
        assembledAt: this.deps.clock.now().toISOString(),
      });
      return ok({
        page,
        relations: source.value.relations,
        backlinks: source.value.backlinks,
      });
    });
  }

  /**
   * The effective classification of the units cited by the given keys: the most restrictive level
   * over the units and their live evidence. A unit that is missing, or whose evidence cannot be
   * read, counts as restricted.
   */
  async citedClassification(
    ctx: UseCaseContext,
    keys: readonly string[],
  ): Promise<Result<Classification>> {
    return this.deps.uow.read(async (tx) => {
      if (keys.length === 0) {
        return ok('internal');
      }
      const units = await this.ports.topics.unitsByKeys(tx, ctx.workspaceId, keys);
      if (!units.ok) {
        return units;
      }
      const inWorkspace = units.value.filter((unit) => unit.workspaceId === ctx.workspaceId);
      if (keys.some((key) => !inWorkspace.some((unit) => unit.key === key))) {
        return ok('restricted');
      }
      const evidence = await this.ports.topics.evidenceClassifications(
        tx,
        ctx.workspaceId,
        inWorkspace.map((unit) => unit.id),
      );
      if (!evidence.ok) {
        return evidence;
      }
      let strictest: Classification = 'internal';
      for (const unit of inWorkspace) {
        const level = effectiveOf(unit, evidence.value);
        if (CLASSIFICATION_RANK[level] > CLASSIFICATION_RANK[strictest]) {
          strictest = level;
        }
      }
      return ok(strictest);
    });
  }

  private async servableUnits(
    tx: Tx,
    workspaceId: string,
    units: readonly KnowledgeUnit[],
  ): Promise<Result<readonly KnowledgeUnit[]>> {
    if (units.length === 0) {
      return ok([]);
    }
    const evidence = await this.ports.topics.evidenceClassifications(
      tx,
      workspaceId,
      units.map((unit) => unit.id),
    );
    if (!evidence.ok) {
      return evidence;
    }
    return ok(units.filter((unit) => effectiveOf(unit, evidence.value) !== 'restricted'));
  }

  private async facetsOf(tx: Tx, workspaceId: string, ast: BookAst): Promise<Result<BookFacets>> {
    const keys = citedUnitKeys(ast);
    if (keys.length === 0) {
      return ok({ flavours: [], domains: [] });
    }
    const units = await this.ports.topics.unitsByKeys(tx, workspaceId, keys);
    if (!units.ok) {
      return units;
    }
    const visible = await this.servableUnits(
      tx,
      workspaceId,
      units.value.filter((unit) => unit.workspaceId === workspaceId),
    );
    if (!visible.ok) {
      return visible;
    }
    const flavours = [...new Set(visible.value.map((unit) => unit.flavour))].sort();
    const domains = [...new Set(visible.value.flatMap((unit) => unit.scope.domains))].sort();
    return ok({ flavours, domains });
  }
}

function effectiveOf(
  unit: KnowledgeUnit,
  evidence: ReadonlyMap<string, readonly UnitEvidenceClassification[]>,
): Classification {
  const rows = evidence.get(unit.id);
  return rows === undefined ? 'restricted' : effectiveClassification(unit.classification, rows);
}

function summaryOf(row: LibraryBookRow, facets: BookFacets): LibraryBookSummary {
  return {
    slug: row.slug,
    title: row.title,
    shelf: row.shelf,
    collections: row.collections,
    tags: row.tags,
    bookKind: row.bookKind,
    rev: row.currentRev,
    facets,
  };
}
