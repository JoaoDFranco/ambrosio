// SPDX-License-Identifier: Apache-2.0
import { compileBookToHtml, type Block, type BookAst } from '@ambrosio/book-compiler';
import type { Result } from '@ambrosio/kernel';
import { describe, expect, it } from 'vitest';

import { buildLibraryHarness, seedClaimUnit, testUuid, type LibraryHarness } from './testing';

const OTHER_WORKSPACE = '99999999-9999-4999-8999-999999999999';

function value<T>(result: Result<T>): T {
  if (!result.ok) {
    throw new Error(`expected ok, got ${result.error.code}: ${result.error.message}`);
  }
  return result.value;
}

function code(result: Result<unknown>): string | null {
  return result.ok ? null : result.error.code;
}

function book(slug: string, blocks: readonly Block[] = defaultBlocks()): BookAst {
  return {
    kind: 'book',
    frontmatter: {
      slug,
      title: 'Refund handbook',
      shelf: 'Runbooks & Ops',
      collections: [],
      tags: [],
      book_kind: 'runbook',
      current_rev: 0,
    },
    children: [{ kind: 'chapter', title: 'Overview', children: blocks }],
  };
}

function defaultBlocks(): readonly Block[] {
  return [
    { kind: 'heading', depth: 2, children: [{ kind: 'text', value: 'Limits' }] },
    {
      kind: 'paragraph',
      children: [
        { kind: 'text', value: 'Refunds above ' },
        { kind: 'code', value: '100' },
        { kind: 'text', value: ' need review.' },
      ],
    },
  ];
}

function saveInput(
  slug: string,
  overrides: Partial<Parameters<LibraryHarness['library']['save']>[1]> = {},
): Parameters<LibraryHarness['library']['save']>[1] {
  return {
    slug,
    shelf: 'Runbooks & Ops',
    collections: [],
    tags: [],
    bookKind: 'runbook',
    ast: book(slug),
    expectedRev: 0,
    ...overrides,
  };
}

describe('library saves', () => {
  it('refuses a book whose Markdown round trip changes its content', async () => {
    const h = buildLibraryHarness();
    const lossy = book('lossy', [{ kind: 'paragraph', children: [] }]);

    const result = await h.library.save(h.ctx(), saveInput('lossy', { ast: lossy }));

    expect(code(result)).toBe('invariant_violated');
    expect(h.books.upserts).toBe(0);
  });

  it('returns a conflict when the expected revision is stale', async () => {
    const h = buildLibraryHarness();
    const first = value(await h.library.save(h.ctx(), saveInput('handbook')));

    const stale = await h.library.save(h.ctx(), saveInput('handbook', { expectedRev: 0 }));
    const next = value(await h.library.save(h.ctx(), saveInput('handbook', { expectedRev: 1 })));

    expect(first.rev).toBe(1);
    expect(code(stale)).toBe('conflict');
    expect(next.rev).toBe(2);
  });

  it('accepts namespaced tags and rejects malformed or repeated ones', async () => {
    const h = buildLibraryHarness();

    const good = await h.library.save(
      h.ctx(),
      saveInput('tagged', { tags: ['team:billing', 'topic:refunds'] }),
    );
    const missingNamespace = await h.library.save(
      h.ctx(),
      saveInput('untagged', { tags: ['refunds'] }),
    );
    const upper = await h.library.save(h.ctx(), saveInput('upper', { tags: ['Team:Billing'] }));
    const repeated = await h.library.save(
      h.ctx(),
      saveInput('repeated', { tags: ['team:billing', 'team:billing'] }),
    );

    expect(good.ok).toBe(true);
    expect(code(missingNamespace)).toBe('validation_failed');
    expect(code(upper)).toBe('validation_failed');
    expect(code(repeated)).toBe('validation_failed');
  });

  it('keeps collections ordered and refuses duplicates', async () => {
    const h = buildLibraryHarness();

    value(await h.library.save(h.ctx(), saveInput('ordered', { collections: ['b', 'a'] })));
    const duplicated = await h.library.save(
      h.ctx(),
      saveInput('duplicated', { collections: ['a', 'a'] }),
    );

    expect(value(await h.library.get(h.ctx(), 'ordered')).collections).toEqual(['b', 'a']);
    expect(code(duplicated)).toBe('validation_failed');
  });

  it('appends no event when a book is saved', async () => {
    const h = buildLibraryHarness();

    value(await h.library.save(h.ctx(), saveInput('quiet')));

    expect(h.events.events).toHaveLength(0);
  });
});

describe('library import and export', () => {
  it('exports Markdown that imports back to a book with an identical hash', async () => {
    const source = buildLibraryHarness();
    value(
      await source.library.save(source.ctx(), saveInput('portable', { tags: ['team:billing'] })),
    );
    const exported = value(
      await source.library.exportDocument(source.ctx(), { slug: 'portable', format: 'md' }),
    );

    const target = buildLibraryHarness();
    const imported = value(
      await target.library.importDocument(target.ctx(), {
        format: 'md',
        text: exported.text,
        shelf: 'Runbooks & Ops',
      }),
    );
    const again = value(
      await target.library.exportDocument(target.ctx(), { slug: imported.slug, format: 'md' }),
    );

    expect(imported).toEqual({ slug: 'portable', rev: 1 });
    expect(again.sha256).toBe(exported.sha256);
    expect(again.text).toBe(exported.text);
  });

  it('imports an exported HTML book', async () => {
    const h = buildLibraryHarness();
    const html = compileBookToHtml(
      { ...book('from-html'), frontmatter: { ...book('from-html').frontmatter, current_rev: 1 } },
      { exportedAt: '2026-01-01T12:00:00.000Z' },
    );

    const imported = value(
      await h.library.importDocument(h.ctx(), {
        format: 'html',
        text: html,
        shelf: 'Runbooks & Ops',
      }),
    );

    expect(imported.slug).toBe('from-html');
  });

  it('refuses to import over an existing slug', async () => {
    const h = buildLibraryHarness();
    value(await h.library.save(h.ctx(), saveInput('taken')));
    const exported = value(
      await h.library.exportDocument(h.ctx(), { slug: 'taken', format: 'md' }),
    );

    const result = await h.library.importDocument(h.ctx(), {
      format: 'md',
      text: exported.text,
      shelf: 'Runbooks & Ops',
    });

    expect(code(result)).toBe('conflict');
  });

  it('rejects a Markdown import that carries raw HTML', async () => {
    const h = buildLibraryHarness();
    value(await h.library.save(h.ctx(), saveInput('source')));
    const exported = value(
      await h.library.exportDocument(h.ctx(), { slug: 'source', format: 'md' }),
    );
    const poisoned = `${exported.text}\n<script>alert(1)</script>\n`;

    const target = buildLibraryHarness();
    const result = await target.library.importDocument(target.ctx(), {
      format: 'md',
      text: poisoned,
      shelf: 'Runbooks & Ops',
    });

    expect(result.ok).toBe(false);
    expect(target.books.upserts).toBe(0);
  });

  it('renders HTML export through the reader policy', async () => {
    const h = buildLibraryHarness();
    value(await h.library.save(h.ctx(), saveInput('readable')));

    const exported = value(
      await h.library.exportDocument(h.ctx(), { slug: 'readable', format: 'html' }),
    );

    expect(h.renderer.styles).toEqual(['reader']);
    expect(exported.text).toContain('data-csp="reader"');
  });
});

describe('library mounts', () => {
  it('records a reference to the book and copies no content', async () => {
    const h = buildLibraryHarness();
    value(await h.library.save(h.ctx(), saveInput('shared')));

    value(await h.library.mount(h.ctx(), { projectId: 'project-1', slug: 'shared', pinnedRev: 1 }));

    const mounts = h.books.allMounts();
    expect(mounts).toHaveLength(1);
    expect(Object.keys(mounts[0] ?? {}).sort()).toEqual([
      'bookId',
      'pinnedRev',
      'projectId',
      'slug',
    ]);
  });

  it('follows the latest revision when no revision is pinned', async () => {
    const h = buildLibraryHarness();
    value(await h.library.save(h.ctx(), saveInput('living')));
    value(
      await h.library.mount(h.ctx(), { projectId: 'project-1', slug: 'living', pinnedRev: null }),
    );
    value(await h.library.save(h.ctx(), saveInput('living', { expectedRev: 1 })));

    expect(h.books.allMounts()[0]?.pinnedRev).toBeNull();
    expect(value(await h.library.get(h.ctx(), 'living')).rev).toBe(2);
  });

  it('refuses a pin to a revision that does not exist and unmounts a mounted book', async () => {
    const h = buildLibraryHarness();
    value(await h.library.save(h.ctx(), saveInput('pinned')));

    const beyond = await h.library.mount(h.ctx(), {
      projectId: 'project-1',
      slug: 'pinned',
      pinnedRev: 5,
    });
    value(await h.library.mount(h.ctx(), { projectId: 'project-1', slug: 'pinned', pinnedRev: 1 }));
    value(await h.library.unmount(h.ctx(), { projectId: 'project-1', slug: 'pinned' }));

    expect(code(beyond)).toBe('validation_failed');
    expect(h.books.allMounts()).toHaveLength(0);
  });
});

describe('library scope and facets', () => {
  function citing(...keys: readonly string[]): BookAst {
    return book(
      'cited',
      keys.map((key) => ({ kind: 'claim_cite', unitKey: key, revision: 1, quote: 'quoted' })),
    );
  }

  it('leaves restricted units out of computed facets', async () => {
    const h = buildLibraryHarness();
    seedClaimUnit(h.state, { id: testUuid(1), key: 'open-unit', flavour: 'concept' });
    seedClaimUnit(h.state, {
      id: testUuid(2),
      key: 'secret-unit',
      flavour: 'pitfall',
      classification: 'restricted',
    });
    value(
      await h.library.save(
        h.ctx(),
        saveInput('cited', { ast: citing('open-unit', 'secret-unit') }),
      ),
    );

    const view = value(await h.library.get(h.ctx(), 'cited'));
    const listed = value(await h.library.list(h.ctx(), { facets: { flavours: ['pitfall'] } }));
    const matching = value(await h.library.list(h.ctx(), { facets: { flavours: ['concept'] } }));

    expect(view.facets.flavours).toEqual(['concept']);
    expect(listed.items).toHaveLength(0);
    expect(matching.items.map((item) => item.slug)).toEqual(['cited']);
  });

  it('leaves out an internal unit whose live evidence is restricted, and one with unreadable evidence', async () => {
    const h = buildLibraryHarness();
    seedClaimUnit(h.state, { id: testUuid(1), key: 'open-unit', flavour: 'concept' });
    seedClaimUnit(h.state, { id: testUuid(2), key: 'tainted-unit', flavour: 'pitfall' });
    seedClaimUnit(h.state, { id: testUuid(3), key: 'unread-unit', flavour: 'metric-definition' });
    h.topics.setEvidence(testUuid(2), [{ classification: 'restricted', withdrawn: false }]);
    h.topics.unreadableEvidence.add(testUuid(3));
    value(
      await h.library.save(
        h.ctx(),
        saveInput('cited', { ast: citing('open-unit', 'tainted-unit', 'unread-unit') }),
      ),
    );
    h.topics.setTopic('mixed', {
      title: 'Mixed',
      unitIds: [testUuid(1), testUuid(2), testUuid(3)],
    });

    const view = value(await h.library.get(h.ctx(), 'cited'));
    const topic = value(await h.library.topic(h.ctx(), 'mixed'));

    expect(view.facets.flavours).toEqual(['concept']);
    expect(JSON.stringify(topic.page)).not.toContain('tainted-unit');
    expect(JSON.stringify(topic.page)).not.toContain('unread-unit');
  });

  it('does not find a book from another workspace', async () => {
    const h = buildLibraryHarness();
    value(await h.library.save(h.ctx(), saveInput('private')));

    const get = await h.library.get(h.ctx(OTHER_WORKSPACE), 'private');
    const listed = value(await h.library.list(h.ctx(OTHER_WORKSPACE), {}));
    const exported = await h.library.exportDocument(h.ctx(OTHER_WORKSPACE), {
      slug: 'private',
      format: 'md',
    });

    expect(code(get)).toBe('not_found');
    expect(listed.items).toHaveLength(0);
    expect(code(exported)).toBe('not_found');
  });

  it('filters the list by shelf, collection and tag and pages the result', async () => {
    const h = buildLibraryHarness();
    value(
      await h.library.save(
        h.ctx(),
        saveInput('one', { collections: ['onboarding'], tags: ['team:billing'] }),
      ),
    );
    value(await h.library.save(h.ctx(), saveInput('two', { shelf: 'Study & Mastery' })));
    value(await h.library.save(h.ctx(), saveInput('three')));

    const byShelf = value(await h.library.list(h.ctx(), { shelf: 'Study & Mastery' }));
    const byCollection = value(await h.library.list(h.ctx(), { collection: 'onboarding' }));
    const byTag = value(await h.library.list(h.ctx(), { tags: ['team:billing'] }));
    const firstPage = value(await h.library.list(h.ctx(), { limit: 2 }));
    const secondPage = value(
      await h.library.list(h.ctx(), { limit: 2, cursor: firstPage.nextCursor ?? '' }),
    );

    expect(byShelf.items.map((item) => item.slug)).toEqual(['two']);
    expect(byCollection.items.map((item) => item.slug)).toEqual(['one']);
    expect(byTag.items.map((item) => item.slug)).toEqual(['one']);
    expect(firstPage.items).toHaveLength(2);
    expect(secondPage.items).toHaveLength(1);
    expect(secondPage.nextCursor).toBeNull();
  });
});

describe('topic views', () => {
  it('computes a read-only topic page from visible units and leaves restricted ones out', async () => {
    const h = buildLibraryHarness();
    seedClaimUnit(h.state, {
      id: testUuid(1),
      key: 'refund-rule',
      statement: 'Refunds need review.',
    });
    seedClaimUnit(h.state, {
      id: testUuid(2),
      key: 'refund-secret',
      statement: 'Hidden detail.',
      classification: 'restricted',
    });
    h.topics.setTopic('refunds', {
      title: 'Refunds',
      unitIds: [testUuid(1), testUuid(2)],
      relations: [{ relation: 'depends_on', toKey: 'payments' }],
      backlinks: ['billing-overview'],
    });

    const view = value(await h.library.topic(h.ctx(), 'refunds'));

    expect(view.page.title).toBe('Refunds');
    expect(view.page.sections.rules.map((item) => item.text)).toEqual(['Refunds need review.']);
    expect(JSON.stringify(view.page)).not.toContain('Hidden detail.');
    expect(view.relations).toEqual([{ relation: 'depends_on', toKey: 'payments' }]);
    expect(view.backlinks).toEqual(['billing-overview']);
    expect(h.books.upserts).toBe(0);
  });

  it('reports a missing topic as not found', async () => {
    const h = buildLibraryHarness();

    expect(code(await h.library.topic(h.ctx(), 'unknown'))).toBe('not_found');
  });
});
