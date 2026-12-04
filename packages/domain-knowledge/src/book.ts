// SPDX-License-Identifier: Apache-2.0
// Knowledge Book outline hierarchy, navigation, backlinks, and page status badges.
// Machine-authored chapter summaries remain drafts until a human approves them.

import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';

import type { Relation } from './relations';
import type { KnowledgeUnit } from './unit';

export type BookPageUnitRef = {
  readonly kind: 'unit';
  readonly key: string;
  readonly unitId: string;
};

export type BookPageComposition = {
  readonly kind: 'composition';
  readonly key: string;
  readonly unitIds: readonly string[];
};

export type BookPage = BookPageUnitRef | BookPageComposition;

export type ChapterSummaryDraft = {
  readonly origin: 'machine';
  readonly approved: false;
  readonly text: string;
  readonly dokLevel: 2;
};

export type Chapter = {
  readonly key: string;
  readonly title: string;
  readonly pages: readonly BookPage[];
  readonly summary: ChapterSummaryDraft | null;
};

export type Book = {
  readonly key: string;
  readonly title: string;
  readonly chapters: readonly Chapter[];
};

export type ShelfKind = 'team-profile' | 'domain';

export type Shelf = {
  readonly key: string;
  readonly title: string;
  readonly kind: ShelfKind;
  readonly books: readonly Book[];
};

export type BookOutline = {
  readonly workspaceId: string;
  readonly shelves: readonly Shelf[];
};

export type PageNavigationBreadcrumbs = {
  readonly workspaceId: string;
  readonly shelfKey: string;
  readonly bookKey: string;
  readonly chapterKey: string;
  readonly pageKey: string;
};

export type PageNavigation = {
  readonly breadcrumbs: PageNavigationBreadcrumbs;
  readonly previous: string | null;
  readonly next: string | null;
};

export type PageStatusBadge = 'verified' | 'stale' | 'contested';

export type PageStatusBadgeInput = {
  readonly unit: KnowledgeUnit;
  readonly stale: boolean;
  readonly relations: readonly Relation[];
};

export type PageStatusBadgeResult = {
  readonly badges: readonly PageStatusBadge[];
  readonly chapterSummary: ChapterSummaryDraft | null;
  readonly showChapterSummary: boolean;
};

function compareCodeUnits(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}

function duplicateKeys(keys: readonly string[]): boolean {
  const seen = new Set<string>();
  for (const key of keys) {
    if (seen.has(key)) {
      return true;
    }
    seen.add(key);
  }
  return false;
}

function pageUnitIds(page: BookPage): readonly string[] {
  if (page.kind === 'unit') {
    return [page.unitId];
  }
  return page.unitIds;
}

export function validateBookOutline(
  outline: BookOutline,
  units: ReadonlyMap<string, KnowledgeUnit>,
): Result<BookOutline, AppError> {
  if (duplicateKeys(outline.shelves.map((shelf) => shelf.key))) {
    return err(appError('validation_failed', 'Shelf keys must be unique within a workspace.'));
  }

  const outlinePageKeys = new Set<string>();

  for (const shelf of outline.shelves) {
    if (duplicateKeys(shelf.books.map((book) => book.key))) {
      return err(appError('validation_failed', 'Book keys must be unique within a shelf.'));
    }
    for (const book of shelf.books) {
      if (duplicateKeys(book.chapters.map((chapter) => chapter.key))) {
        return err(appError('validation_failed', 'Chapter keys must be unique within a book.'));
      }
      for (const chapter of book.chapters) {
        for (const page of chapter.pages) {
          if (outlinePageKeys.has(page.key)) {
            return err(
              appError('validation_failed', 'Page keys must be unique within a workspace outline.'),
            );
          }
          outlinePageKeys.add(page.key);
          if (page.kind === 'composition' && page.unitIds.length === 0) {
            return err(
              appError('validation_failed', 'Composition pages must reference at least one unit.'),
            );
          }
          for (const unitId of pageUnitIds(page)) {
            const unit = units.get(unitId);
            if (unit === undefined) {
              return err(appError('validation_failed', 'Page references an unknown unit.'));
            }
            if (unit.workspaceId !== outline.workspaceId) {
              return err(
                appError(
                  'validation_failed',
                  'Pages must not reference units from another workspace.',
                ),
              );
            }
          }
        }
      }
    }
  }

  return ok(outline);
}

type FlatPage = {
  readonly pageKey: string;
  readonly shelfKey: string;
  readonly bookKey: string;
  readonly chapterKey: string;
};

function flattenOutline(outline: BookOutline): readonly FlatPage[] {
  const pages: FlatPage[] = [];
  for (const shelf of outline.shelves) {
    for (const book of shelf.books) {
      for (const chapter of book.chapters) {
        for (const page of chapter.pages) {
          pages.push({
            pageKey: page.key,
            shelfKey: shelf.key,
            bookKey: book.key,
            chapterKey: chapter.key,
          });
        }
      }
    }
  }
  return pages;
}

export function resolvePageNavigation(
  outline: BookOutline,
  pageKey: string,
): Result<PageNavigation, AppError> {
  const flat = flattenOutline(outline);
  const index = flat.findIndex((entry) => entry.pageKey === pageKey);
  if (index < 0) {
    return err(appError('not_found', 'Page key is not present in the outline.'));
  }
  const current = flat[index];
  if (current === undefined) {
    return err(appError('not_found', 'Page key is not present in the outline.'));
  }
  const previous = index > 0 ? (flat[index - 1]?.pageKey ?? null) : null;
  const next = index < flat.length - 1 ? (flat[index + 1]?.pageKey ?? null) : null;
  return ok({
    breadcrumbs: {
      workspaceId: outline.workspaceId,
      shelfKey: current.shelfKey,
      bookKey: current.bookKey,
      chapterKey: current.chapterKey,
      pageKey: current.pageKey,
    },
    previous,
    next,
  });
}

export function computeBacklinks(
  unitId: string,
  relations: readonly Relation[],
): readonly Relation[] {
  return relations
    .filter((relation) => relation.toUnit === unitId && relation.status === 'accepted')
    .sort((left, right) => {
      const fromCompare = compareCodeUnits(left.fromUnit, right.fromUnit);
      if (fromCompare !== 0) {
        return fromCompare;
      }
      const kindCompare = compareCodeUnits(left.relation, right.relation);
      if (kindCompare !== 0) {
        return kindCompare;
      }
      return compareCodeUnits(left.id, right.id);
    });
}

export function pageStatusBadges(input: PageStatusBadgeInput): PageStatusBadgeResult {
  const badges: PageStatusBadge[] = [];
  if (input.unit.confidence === 'verified') {
    badges.push('verified');
  }
  if (input.stale) {
    badges.push('stale');
  }
  const contested = input.relations.some(
    (relation) =>
      relation.status === 'accepted' &&
      relation.relation === 'contradicts' &&
      (relation.toUnit === input.unit.id || relation.fromUnit === input.unit.id),
  );
  if (contested) {
    badges.push('contested');
  }
  return {
    badges,
    chapterSummary: null,
    showChapterSummary: false,
  };
}

export function chapterSummaryPresentation(
  summary: ChapterSummaryDraft | null,
): PageStatusBadgeResult {
  if (summary === null) {
    return { badges: [], chapterSummary: null, showChapterSummary: false };
  }
  return {
    badges: [],
    chapterSummary: summary,
    showChapterSummary: false,
  };
}
