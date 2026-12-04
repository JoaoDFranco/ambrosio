// SPDX-License-Identifier: Apache-2.0
import type { Tx } from '@ambrosio/app-kit';
import type { CreateTicketDraftRow } from '@ambrosio/app-tickets';
import type { TicketFieldMap, TicketIssue, TicketSpec } from '@ambrosio/schemas';
import { beforeAll, describe, expect, it } from 'vitest';

import { txOf } from '../unit-of-work.js';
import {
  FIXTURE_PROJECT_ID,
  databaseTestsConfigured,
  ensureFixtureRows,
  rolledBackAs,
} from './repository-db-test.js';
import {
  PgTicketDraftRepository,
  PgTicketFieldMapRepository,
  PgTicketIssueCacheRepository,
} from './tickets.js';

const WORKSPACE = '00000000-0000-4000-8000-0000000b0001';

function uuid(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

function draftRow(n: number, overrides: Partial<CreateTicketDraftRow> = {}): CreateTicketDraftRow {
  return {
    id: uuid(n),
    workspaceId: WORKSPACE,
    flavourKey: 'feature',
    flavourVersion: '1.0.0',
    parentDraftId: null,
    createdBy: 'tester',
    intent: 'add a thing',
    links: ['https://example.com/a'],
    unitRefs: ['unit-a@r1'],
    codePointers: ['src/a.ts'],
    classification: 'internal',
    parentEpicKey: null,
    agentSessionId: 'session-1',
    ticketSite: 'site-a',
    ...overrides,
  };
}

function specFor(draftId: string): TicketSpec {
  return {
    schema: 'ambrosio.ticket/feature@1',
    flavour: { key: 'feature', version: '1.0.0' },
    target: { provider: 'local_md', container: 'PROJ', kind: 'task' },
    title: 'Add a thing',
    references: [],
    classification: 'confidential',
    draftId,
    origin: 'studio',
    sections: { summary: 'Do the thing' },
  };
}

function issue(key: string, overrides: Partial<TicketIssue> = {}): TicketIssue {
  return {
    provider: 'local_md',
    externalId: `id-${key}`,
    externalKey: key,
    url: null,
    kind: 'task',
    title: `Title ${key}`,
    statusCategory: 'todo',
    providerStatus: 'Open',
    parentKey: null,
    labels: ['a'],
    assignee: null,
    iteration: null,
    renderedBodyMd: `Body of ${key}`,
    updatedAt: '2030-01-01T00:00:00.000Z',
    providerMeta: {},
    ...overrides,
  };
}

const enabled = databaseTestsConfigured();

describe.skipIf(!enabled)('PgTicketDraftRepository', () => {
  const drafts = new PgTicketDraftRepository();

  it('creates a draft with its context and reads it back', async () => {
    const read = await rolledBackAs('app', async (tx) => {
      await drafts.create(tx, draftRow(1));
      return drafts.get(tx, WORKSPACE, uuid(1));
    });
    expect(read.ok).toBe(true);
    const value = read.ok ? read.value : null;
    expect(value?.status).toBe('draft');
    expect(value?.intent).toBe('add a thing');
    expect(value?.links).toEqual(['https://example.com/a']);
    expect(value?.unitRefs).toEqual(['unit-a@r1']);
    expect(value?.agentSessionId).toBe('session-1');
    expect(value?.ticketSite).toBe('site-a');
    expect(value?.classification).toBe('internal');
    expect(value?.spec).toBeNull();
  });

  it('does not return a draft of another workspace', async () => {
    const read = await rolledBackAs('app', async (tx) => {
      await drafts.create(tx, draftRow(2));
      return drafts.get(tx, uuid(9999), uuid(2));
    });
    expect(read).toEqual({ ok: true, value: null });
  });

  it('pages drafts oldest first with a cursor and caps the page size', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      for (const n of [11, 12, 13]) {
        await drafts.create(tx, draftRow(n));
      }
      const first = await drafts.listPage(tx, WORKSPACE, { limit: 2 });
      const second = first.ok
        ? await drafts.listPage(tx, WORKSPACE, {
            limit: 2,
            cursor: first.value.nextCursor ?? undefined,
          })
        : first;
      const capped = await drafts.list(tx, WORKSPACE, { limit: 1000 });
      const badCursor = await drafts.list(tx, WORKSPACE, { cursor: 'not-a-cursor!' });
      return { first, second, capped, badCursor };
    });
    expect(outcome.first.ok && outcome.first.value.items.map((d) => d.id)).toEqual([
      uuid(11),
      uuid(12),
    ]);
    expect(outcome.first.ok && outcome.first.value.nextCursor).not.toBeNull();
    expect(outcome.second.ok && outcome.second.value.items.map((d) => d.id)).toEqual([uuid(13)]);
    expect(outcome.second.ok && outcome.second.value.nextCursor).toBeNull();
    expect(outcome.capped.ok && outcome.capped.value).toHaveLength(3);
    expect(!outcome.badCursor.ok && outcome.badCursor.error.code).toBe('validation_failed');
  });

  it('lists root drafts and children separately', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      await drafts.create(tx, draftRow(21));
      await drafts.create(tx, draftRow(22, { parentDraftId: uuid(21) }));
      const roots = await drafts.list(tx, WORKSPACE, { parentDraftId: null });
      const children = await drafts.listChildren(tx, WORKSPACE, uuid(21));
      const byParent = await drafts.list(tx, WORKSPACE, { parentDraftId: uuid(21) });
      return { roots, children, byParent };
    });
    expect(outcome.roots.ok && outcome.roots.value.map((d) => d.id)).toEqual([uuid(21)]);
    expect(outcome.children.ok && outcome.children.value.map((d) => d.id)).toEqual([uuid(22)]);
    expect(outcome.byParent.ok && outcome.byParent.value.map((d) => d.id)).toEqual([uuid(22)]);
  });

  it('updates the spec, status, body and estimate together', async () => {
    const updated = await rolledBackAs('app', async (tx) => {
      await drafts.create(tx, draftRow(31));
      return drafts.update(tx, WORKSPACE, uuid(31), {
        spec: specFor(uuid(31)),
        status: 'validated',
        bodyMd: '# body',
        providerBody: { type: 'doc' },
        estimate: '3',
      });
    });
    expect(updated.ok).toBe(true);
    const value = updated.ok ? updated.value : null;
    expect(value?.status).toBe('validated');
    expect(value?.bodyMd).toBe('# body');
    expect(value?.providerBody).toEqual({ type: 'doc' });
    expect(value?.estimate).toBe('3');
    expect(value?.classification).toBe('confidential');
    expect(value?.intent).toBe('add a thing');
  });

  it('refuses a status change on a published draft', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      await drafts.create(tx, draftRow(41));
      await drafts.update(tx, WORKSPACE, uuid(41), { status: 'published' });
      const again = await drafts.update(tx, WORKSPACE, uuid(41), { status: 'draft' });
      const missing = await drafts.update(tx, WORKSPACE, uuid(4040), { status: 'validated' });
      return { again, missing };
    });
    expect(!outcome.again.ok && outcome.again.error.code).toBe('conflict');
    expect(!outcome.missing.ok && outcome.missing.error.code).toBe('not_found');
  });

  it('saves a ticket link once per draft and reads it back', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      await drafts.create(tx, draftRow(51));
      await drafts.update(tx, WORKSPACE, uuid(51), { spec: specFor(uuid(51)) });
      const none = await drafts.getTicketLink(tx, WORKSPACE, uuid(51));
      const saved = await drafts.saveTicketLink(tx, WORKSPACE, uuid(51), 'PROJ-1', 1);
      const resaved = await drafts.saveTicketLink(tx, WORKSPACE, uuid(51), 'PROJ-1', 2);
      const otherKey = await drafts.saveTicketLink(tx, WORKSPACE, uuid(51), 'PROJ-2', 2);
      const found = await drafts.getTicketLink(tx, WORKSPACE, uuid(51));
      const wrongWorkspace = await drafts.getTicketLink(tx, uuid(9999), uuid(51));
      return { none, saved, resaved, otherKey, found, wrongWorkspace };
    });
    expect(outcome.none).toEqual({ ok: true, value: null });
    expect(outcome.saved.ok).toBe(true);
    expect(outcome.resaved.ok).toBe(true);
    expect(!outcome.otherKey.ok && outcome.otherKey.error.code).toBe('conflict');
    expect(outcome.found).toEqual({ ok: true, value: { issueKey: 'PROJ-1' } });
    expect(outcome.wrongWorkspace).toEqual({ ok: true, value: null });
  });

  it('needs a spec before a draft can be linked and refuses a blank key', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      await drafts.create(tx, draftRow(61));
      const noSpec = await drafts.saveTicketLink(tx, WORKSPACE, uuid(61), 'PROJ-1', 1);
      await drafts.update(tx, WORKSPACE, uuid(61), { spec: specFor(uuid(61)) });
      const blank = await drafts.saveTicketLink(tx, WORKSPACE, uuid(61), '   ', 1);
      return { noSpec, blank };
    });
    expect(!outcome.noSpec.ok && outcome.noSpec.error.code).toBe('precondition_failed');
    expect(!outcome.blank.ok && outcome.blank.error.code).toBe('validation_failed');
  });
});

describe.skipIf(!enabled)('PgTicketFieldMapRepository', () => {
  const map: TicketFieldMap = {
    provider: 'local_md',
    container: 'PROJ',
    kind: 'task',
    fields: [{ id: 'f1', name: 'Estimate', required: false, schemaType: 'number' }],
    fetchedAt: '2030-01-01T00:00:00.000Z',
  };

  it('returns null for a map that was never cached', async () => {
    const found = await rolledBackAs('app', (tx) =>
      new PgTicketFieldMapRepository(txOf(tx), 'local_md').get('NOPE', 'task'),
    );
    expect(found).toEqual({ ok: true, value: null });
  });

  it('caches a map and replaces it on a second write', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      const repository = new PgTicketFieldMapRepository(txOf(tx), 'local_md');
      await repository.upsert(tx, map);
      const first = await repository.get('PROJ', 'task');
      await repository.upsert(tx, { ...map, fields: [], fetchedAt: '2030-02-01T00:00:00.000Z' });
      const second = await repository.get('PROJ', 'task');
      const otherProvider = await new PgTicketFieldMapRepository(txOf(tx), 'other').get(
        'PROJ',
        'task',
      );
      return { first, second, otherProvider };
    });
    expect(outcome.first).toEqual({ ok: true, value: map });
    expect(outcome.second.ok && outcome.second.value?.fields).toEqual([]);
    expect(outcome.second.ok && outcome.second.value?.fetchedAt).toBe('2030-02-01T00:00:00.000Z');
    expect(outcome.otherProvider).toEqual({ ok: true, value: null });
  });
});

describe.skipIf(!enabled)('PgTicketIssueCacheRepository', () => {
  const cache = new PgTicketIssueCacheRepository();
  const synced = '2030-01-01T00:00:00.000Z';

  beforeAll(ensureFixtureRows);

  async function seeded<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return rolledBackAs('app', async (tx) => {
      await cache.upsertMany(
        tx,
        FIXTURE_PROJECT_ID,
        'local_md',
        [
          issue('A-1', { statusCategory: 'todo' }),
          issue('A-2', { statusCategory: 'done', parentKey: 'A-1', title: 'Fix 100% of _it_' }),
          issue('A-3', { statusCategory: 'done', renderedBodyMd: 'mentions Needle here' }),
        ],
        synced,
      );
      return fn(tx);
    });
  }

  it('upserts idempotently and counts written rows', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      const first = await cache.upsertMany(
        tx,
        FIXTURE_PROJECT_ID,
        'local_md',
        [issue('A-1'), issue('A-1'), issue('A-2')],
        synced,
      );
      const second = await cache.upsertMany(
        tx,
        FIXTURE_PROJECT_ID,
        'local_md',
        [issue('A-1'), issue('A-2')],
        '2030-01-02T00:00:00.000Z',
      );
      const all = await cache.search(tx, FIXTURE_PROJECT_ID, {}, {});
      return { first, second, all };
    });
    expect(outcome.first).toEqual({ ok: true, value: 2 });
    expect(outcome.second).toEqual({ ok: true, value: 2 });
    expect(outcome.all.ok && outcome.all.value.items.map((i) => i.externalKey)).toEqual([
      'A-1',
      'A-2',
    ]);
  });

  it('never lets an older sync overwrite a newer one', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      await cache.upsertMany(
        tx,
        FIXTURE_PROJECT_ID,
        'local_md',
        [issue('A-1', { title: 'New' })],
        '2030-03-01T00:00:00.000Z',
      );
      const older = await cache.upsertMany(
        tx,
        FIXTURE_PROJECT_ID,
        'local_md',
        [issue('A-1', { title: 'Old' })],
        '2030-02-01T00:00:00.000Z',
      );
      const read = await cache.get(tx, FIXTURE_PROJECT_ID, 'local_md', 'A-1');
      return { older, read };
    });
    expect(outcome.older).toEqual({ ok: true, value: 0 });
    expect(outcome.read.ok && outcome.read.value?.title).toBe('New');
  });

  it('refuses issues that belong to another provider', async () => {
    const result = await rolledBackAs('app', (tx) =>
      cache.upsertMany(
        tx,
        FIXTURE_PROJECT_ID,
        'local_md',
        [issue('A-1', { provider: 'other' })],
        synced,
      ),
    );
    expect(!result.ok && result.error.code).toBe('validation_failed');
  });

  it('searches by status category, parent key and text', async () => {
    const outcome = await seeded(async (tx) => {
      const done = await cache.search(tx, FIXTURE_PROJECT_ID, { statusCategory: 'done' }, {});
      const children = await cache.search(tx, FIXTURE_PROJECT_ID, { parentKey: 'A-1' }, {});
      const body = await cache.search(tx, FIXTURE_PROJECT_ID, { text: 'needle' }, {});
      const literal = await cache.search(tx, FIXTURE_PROJECT_ID, { text: '100% of _it_' }, {});
      const wildcard = await cache.search(tx, FIXTURE_PROJECT_ID, { text: '%' }, {});
      return { done, children, body, literal, wildcard };
    });
    const keys = (r: typeof outcome.done) => (r.ok ? r.value.items.map((i) => i.externalKey) : []);
    expect(keys(outcome.done)).toEqual(['A-2', 'A-3']);
    expect(keys(outcome.children)).toEqual(['A-2']);
    expect(keys(outcome.body)).toEqual(['A-3']);
    expect(keys(outcome.literal)).toEqual(['A-2']);
    expect(keys(outcome.wildcard)).toEqual(['A-2']);
  });

  it('pages search results by key', async () => {
    const outcome = await seeded(async (tx) => {
      const first = await cache.search(tx, FIXTURE_PROJECT_ID, {}, { limit: 2 });
      const second = await cache.search(
        tx,
        FIXTURE_PROJECT_ID,
        {},
        { limit: 2, cursor: first.ok ? (first.value.nextCursor ?? undefined) : undefined },
      );
      return { first, second };
    });
    expect(outcome.first.ok && outcome.first.value.items.map((i) => i.externalKey)).toEqual([
      'A-1',
      'A-2',
    ]);
    expect(outcome.second.ok && outcome.second.value.items.map((i) => i.externalKey)).toEqual([
      'A-3',
    ]);
    expect(outcome.second.ok && outcome.second.value.nextCursor).toBeNull();
  });

  it('returns null for an issue that is not cached', async () => {
    const found = await rolledBackAs('app', (tx) =>
      cache.get(tx, FIXTURE_PROJECT_ID, 'local_md', 'ZZ-9'),
    );
    expect(found).toEqual({ ok: true, value: null });
  });
});
