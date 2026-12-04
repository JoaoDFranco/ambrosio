// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import type { KnowledgeUnit } from './unit';
import {
  chapterSummaryPresentation,
  computeBacklinks,
  pageStatusBadges,
  resolvePageNavigation,
  validateBookOutline,
  type BookOutline,
  type ChapterSummaryDraft,
} from './book';
import type { Relation } from './relations';

function makeUnit(overrides: Partial<KnowledgeUnit>): KnowledgeUnit {
  return {
    id: 'unit-1',
    workspaceId: 'ws-work',
    key: 'acme/book/page',
    flavour: 'concept',
    status: 'accepted',
    currentRevisionId: 'rev-1',
    dok: 1,
    confidence: 'supported',
    humanConfirmed: true,
    classification: 'internal',
    halfLife: 'short',
    scope: { domains: ['platform'], concepts: [], repos: [] },
    validFrom: null,
    validTo: null,
    lastVerifiedAt: null,
    supersededBy: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function outline(): BookOutline {
  return {
    workspaceId: 'ws-work',
    shelves: [
      {
        key: 'platform',
        title: 'Platform',
        kind: 'domain',
        books: [
          {
            key: 'analytics',
            title: 'Analytics',
            chapters: [
              {
                key: 'email',
                title: 'Email',
                pages: [
                  { kind: 'unit', key: 'page-one', unitId: 'unit-1' },
                  { kind: 'unit', key: 'page-two', unitId: 'unit-2' },
                ],
                summary: null,
              },
            ],
          },
        ],
      },
    ],
  };
}

describe('validateBookOutline', () => {
  it('rejects duplicate sibling keys and pages citing another workspace units', () => {
    const units = new Map<string, KnowledgeUnit>([
      ['unit-1', makeUnit({ id: 'unit-1' })],
      ['unit-2', makeUnit({ id: 'unit-2', workspaceId: 'ws-lit', key: 'literature/other' })],
    ]);

    const duplicatePages = validateBookOutline(
      {
        workspaceId: 'ws-work',
        shelves: [
          {
            key: 'platform',
            title: 'Platform',
            kind: 'domain',
            books: [
              {
                key: 'analytics',
                title: 'Analytics',
                chapters: [
                  {
                    key: 'email',
                    title: 'Email',
                    pages: [
                      { kind: 'unit', key: 'dup', unitId: 'unit-1' },
                      { kind: 'unit', key: 'dup', unitId: 'unit-1' },
                    ],
                    summary: null,
                  },
                ],
              },
            ],
          },
        ],
      },
      units,
    );
    expect(duplicatePages.ok).toBe(false);

    const foreign = validateBookOutline(outline(), units);
    expect(foreign.ok).toBe(false);

    const emptyComposition = validateBookOutline(
      {
        workspaceId: 'ws-work',
        shelves: [
          {
            key: 'platform',
            title: 'Platform',
            kind: 'domain',
            books: [
              {
                key: 'analytics',
                title: 'Analytics',
                chapters: [
                  {
                    key: 'email',
                    title: 'Email',
                    pages: [{ kind: 'composition', key: 'empty', unitIds: [] }],
                    summary: null,
                  },
                ],
              },
            ],
          },
        ],
      },
      new Map([['unit-1', makeUnit({})]]),
    );
    expect(emptyComposition.ok).toBe(false);
  });

  it('rejects duplicate page keys across chapters in the same outline', () => {
    const units = new Map<string, KnowledgeUnit>([
      ['unit-1', makeUnit({ id: 'unit-1' })],
      ['unit-2', makeUnit({ id: 'unit-2', key: 'acme/book/two' })],
    ]);
    const duplicateAcrossChapters = validateBookOutline(
      {
        workspaceId: 'ws-work',
        shelves: [
          {
            key: 'platform',
            title: 'Platform',
            kind: 'domain',
            books: [
              {
                key: 'analytics',
                title: 'Analytics',
                chapters: [
                  {
                    key: 'email',
                    title: 'Email',
                    pages: [{ kind: 'unit', key: 'shared-page', unitId: 'unit-1' }],
                    summary: null,
                  },
                  {
                    key: 'sms',
                    title: 'SMS',
                    pages: [{ kind: 'unit', key: 'shared-page', unitId: 'unit-2' }],
                    summary: null,
                  },
                ],
              },
            ],
          },
        ],
      },
      units,
    );
    expect(duplicateAcrossChapters.ok).toBe(false);
  });
});

describe('resolvePageNavigation', () => {
  it('returns breadcrumbs, previous and next, and not_found for an unknown page', () => {
    const units = new Map<string, KnowledgeUnit>([
      ['unit-1', makeUnit({ id: 'unit-1' })],
      ['unit-2', makeUnit({ id: 'unit-2', key: 'acme/book/two' })],
    ]);
    const valid = validateBookOutline(outline(), units);
    expect(valid.ok).toBe(true);

    const middle = resolvePageNavigation(outline(), 'page-two');
    expect(middle.ok).toBe(true);
    if (middle.ok) {
      expect(middle.value.breadcrumbs).toEqual({
        workspaceId: 'ws-work',
        shelfKey: 'platform',
        bookKey: 'analytics',
        chapterKey: 'email',
        pageKey: 'page-two',
      });
      expect(middle.value.previous).toBe('page-one');
      expect(middle.value.next).toBe(null);
    }

    const missing = resolvePageNavigation(outline(), 'missing');
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error.code).toBe('not_found');
    }
  });
});

describe('computeBacklinks and pageStatusBadges', () => {
  it('includes only accepted incoming relations and badges reflect verified, stale and contested', () => {
    const relations: Relation[] = [
      {
        id: 'rel-in',
        fromUnit: 'unit-other',
        toUnit: 'unit-1',
        relation: 'supports',
        origin: 'human',
        status: 'accepted',
        validFrom: null,
        validTo: null,
      },
      {
        id: 'rel-proposed',
        fromUnit: 'unit-x',
        toUnit: 'unit-1',
        relation: 'cites',
        origin: 'human',
        status: 'proposed',
        validFrom: null,
        validTo: null,
      },
      {
        id: 'rel-contradict',
        fromUnit: 'unit-y',
        toUnit: 'unit-1',
        relation: 'contradicts',
        origin: 'human',
        status: 'accepted',
        validFrom: null,
        validTo: null,
      },
    ];
    const backlinks = computeBacklinks('unit-1', relations);
    expect(backlinks.map((rel) => rel.id)).toEqual(['rel-in', 'rel-contradict']);

    const badges = pageStatusBadges({
      unit: makeUnit({ id: 'unit-1', confidence: 'verified' }),
      stale: true,
      relations,
    });
    expect(badges.badges).toEqual(['verified', 'stale', 'contested']);

    const summary: ChapterSummaryDraft = {
      origin: 'machine',
      approved: false,
      text: 'Draft chapter summary.',
      dokLevel: 2,
    };
    const summaryView = pageStatusBadges({
      unit: makeUnit({}),
      stale: false,
      relations: [],
    });
    expect(summaryView.showChapterSummary).toBe(false);
    expect(summaryView.chapterSummary).toBe(null);
    const draft = chapterSummaryPresentation(summary);
    expect(draft.showChapterSummary).toBe(false);
    expect(draft.chapterSummary?.approved).toBe(false);
  });
});
