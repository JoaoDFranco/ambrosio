// SPDX-License-Identifier: Apache-2.0

import type { TicketDraft, TicketStatusCategory, ToggleKey } from '@ambrosio/schemas';
import { describe, expect, it } from 'vitest';

import { TRELLO_BASE_URL, TrelloTicketProvider } from './trello-adapter';
import {
  CapturingLogger,
  fixedClock,
  fixture,
  FAKE_TRELLO_KEY,
  FAKE_TRELLO_TOKEN,
  FakeHttp,
  jsonResponse,
  memorySecrets,
  writeFor,
} from './testing/ticket-test-kit';

const BOARD = '5f0a1b2c3d4e5f6a7b8c9d0e';
const API = '/1';

const listStatusMap: Readonly<Record<string, TicketStatusCategory>> = {
  'list-todo': 'todo',
  'list-doing': 'in_progress',
  'list-review': 'review',
  'list-done': 'done',
};

type Built = { provider: TrelloTicketProvider; http: FakeHttp; logger: CapturingLogger };

async function build(
  options: {
    writesOn?: boolean;
    map?: Readonly<Record<string, TicketStatusCategory>>;
    lists?: string;
    secrets?: Record<string, string>;
  } = {},
): Promise<Built> {
  const http = new FakeHttp();
  const logger = new CapturingLogger();
  http.json('GET', `${API}/boards/${BOARD}/lists`, fixture('trello', options.lists ?? 'board-lists'));
  http.json('GET', `${API}/boards/${BOARD}/cards`, fixture('trello', 'board-cards'));
  http.json('GET', `${API}/boards/${BOARD}/labels`, fixture('trello', 'board-labels'));
  http.json('GET', `${API}/cards/aB3dE5gH`, fixture('trello', 'card-ab3de5gh'));
  const created = await TrelloTicketProvider.create({
    baseUrl: TRELLO_BASE_URL,
    workspaceSlug: 'demo',
    secrets: memorySecrets(
      options.secrets ?? { 'trello.apikey': FAKE_TRELLO_KEY, 'trello.token': FAKE_TRELLO_TOKEN },
    ),
    fetchFn: http.fetchFn,
    sleep: () => Promise.resolve(),
    clock: fixedClock(),
    logger,
    boardId: BOARD,
    listStatusMap: options.map ?? listStatusMap,
    toggles: {
      isOn: (key: ToggleKey) => key === 'tickets.writes.enabled' && options.writesOn !== false,
    },
  });
  if (!created.ok) {
    throw new Error(created.error.message);
  }
  http.calls.length = 0;
  return { provider: created.value, http, logger };
}

const draft: TicketDraft = {
  provider: 'trello',
  container: BOARD,
  kind: 'card',
  title: 'New work',
  bodyMd: 'Details here.',
  labels: ['ambrosio'],
  fields: {},
};

function transitionWriteFor(toCategory: string, providerTransitionId: string | null = null): ReturnType<typeof writeFor> {
  return writeFor({
    kind: 'transition',
    provider: 'trello',
    externalKey: 'aB3dE5gH',
    toCategory,
    providerTransitionId,
  });
}

describe('TrelloTicketProvider construction', () => {
  it('fails when an open list on the board has no status category', async () => {
    const http = new FakeHttp();
    http.json('GET', `${API}/boards/${BOARD}/lists`, fixture('trello', 'board-lists-with-unmapped'));
    const created = await TrelloTicketProvider.create({
      baseUrl: TRELLO_BASE_URL,
      workspaceSlug: 'demo',
      secrets: memorySecrets({ 'trello.apikey': FAKE_TRELLO_KEY, 'trello.token': FAKE_TRELLO_TOKEN }),
      fetchFn: http.fetchFn,
      sleep: () => Promise.resolve(),
      clock: fixedClock(),
      logger: new CapturingLogger(),
      boardId: BOARD,
      listStatusMap,
      toggles: { isOn: () => true },
    });
    expect(created.ok === false && created.error.code).toBe('validation_failed');
    expect(created.ok === false && created.error.details?.['lists']).toEqual(['Parking lot']);
  });

  it('rejects a malformed board id before any request', async () => {
    const http = new FakeHttp();
    const created = await TrelloTicketProvider.create({
      baseUrl: TRELLO_BASE_URL,
      workspaceSlug: 'demo',
      secrets: memorySecrets({}),
      fetchFn: http.fetchFn,
      sleep: () => Promise.resolve(),
      clock: fixedClock(),
      logger: new CapturingLogger(),
      boardId: '../boards',
      listStatusMap,
      toggles: { isOn: () => true },
    });
    expect(created.ok === false && created.error.code).toBe('validation_failed');
    expect(http.calls).toHaveLength(0);
  });
});

describe('TrelloTicketProvider reads', () => {
  it('maps a card into the neutral shape and sends credentials in the header only', async () => {
    const { provider, http } = await build();
    const result = await provider.getIssue('aB3dE5gH');
    expect(result.ok && result.value).toMatchObject({
      provider: 'trello',
      externalId: '64b000000000000000000001',
      externalKey: 'aB3dE5gH',
      url: 'https://trello.com/c/aB3dE5gH',
      kind: 'card',
      title: 'Add login page',
      statusCategory: 'in_progress',
      providerStatus: 'list-doing',
      parentKey: null,
      labels: ['ambrosio'],
      assignee: 'Ada Example',
      iteration: null,
      renderedBodyMd: '## Goal\n\nUsers can sign in.',
      updatedAt: '2026-01-15T11:00:00.000Z',
    });
    const call = http.calls[0];
    expect(call?.headers['authorization']).toBe(
      `OAuth oauth_consumer_key="${FAKE_TRELLO_KEY}", oauth_token="${FAKE_TRELLO_TOKEN}"`,
    );
    expect(call?.url).not.toContain(FAKE_TRELLO_KEY);
    expect(call?.url).not.toContain(FAKE_TRELLO_TOKEN);
    expect(call?.query.get('key')).toBeNull();
    expect(call?.query.get('token')).toBeNull();
  });

  it('fails at construction without a request when a credential is missing', async () => {
    const http = new FakeHttp();
    const created = await TrelloTicketProvider.create({
      baseUrl: TRELLO_BASE_URL,
      workspaceSlug: 'demo',
      secrets: memorySecrets({ 'trello.apikey': FAKE_TRELLO_KEY }),
      fetchFn: http.fetchFn,
      sleep: () => Promise.resolve(),
      clock: fixedClock(),
      logger: new CapturingLogger(),
      boardId: BOARD,
      listStatusMap,
      toggles: { isOn: () => true },
    });
    expect(created.ok === false && created.error.code).toBe('precondition_failed');
    expect(http.calls).toHaveLength(0);
  });

  it('exposes checklist items as read-only children keyed by card and item', async () => {
    const { provider } = await build();
    const children = await provider.listChildren('aB3dE5gH', null);
    expect(children.ok && children.value.issues.map((issue) => issue.externalKey)).toEqual([
      'aB3dE5gH#item1',
      'aB3dE5gH#item2',
    ]);
    expect(children.ok && children.value.issues.map((issue) => issue.statusCategory)).toEqual([
      'done',
      'todo',
    ]);
    expect(children.ok && children.value.issues[0]).toMatchObject({
      kind: 'checklist_item',
      parentKey: null,
      title: 'Write the form',
    });
    const item = await provider.getIssue('aB3dE5gH#item2');
    expect(item.ok && item.value?.title).toBe('Add validation');
    const missing = await provider.getIssue('aB3dE5gH#nothing');
    expect(missing).toEqual({ ok: true, value: null });
  });

  it('answers null for a missing card and rejects a malformed key', async () => {
    const { provider } = await build();
    expect(await provider.getIssue('zZ9yX8wV')).toEqual({ ok: true, value: null });
    const bad = await provider.getIssue('short');
    expect(bad.ok === false && bad.error.code).toBe('validation_failed');
  });

  it('refuses to read a card that sits in a list without a status category', async () => {
    const { provider, http } = await build();
    http.json('GET', `${API}/cards/aB3dE5gH`, {
      ...(fixture('trello', 'card-ab3de5gh') as Record<string, unknown>),
      idList: 'list-parking',
    });
    const result = await provider.getIssue('aB3dE5gH');
    expect(result.ok === false && result.error.code).toBe('validation_failed');
  });

  it('searches the board locally, sorted by position, and pages by slice', async () => {
    const { provider } = await build();
    const all = await provider.searchIssues({ container: BOARD, limit: 2 });
    expect(all.ok && all.value.issues.map((issue) => issue.externalKey)).toEqual(['aB3dE5gH', 'cD4eF6hJ']);
    expect(all.ok && all.value.nextCursor).toBe('2');
    const second = await provider.searchIssues({ container: BOARD, limit: 2, cursor: '2' });
    expect(second.ok && second.value.issues.map((issue) => issue.externalKey)).toEqual(['eF5gH7jK', 'gH6jK8mN']);
    expect(second.ok && second.value.nextCursor).toBeNull();

    const byStatus = await provider.searchIssues({ statusCategories: ['review', 'todo'] });
    expect(byStatus.ok && byStatus.value.issues.map((issue) => issue.externalKey)).toEqual(['eF5gH7jK', 'gH6jK8mN']);
    const byLabel = await provider.searchIssues({ labels: ['ambrosio'], text: 'LOGIN' });
    expect(byLabel.ok && byLabel.value.issues.map((issue) => issue.externalKey)).toEqual(['aB3dE5gH']);
    const iteration = await provider.searchIssues({ iterationId: 'none' });
    expect(iteration.ok && iteration.value.issues).toEqual([]);
  });

  it('stops at the paging cap and flags truncation', async () => {
    const { provider, http } = await build();
    const template = fixture('trello', 'card-gh6jk8mn-todo') as Record<string, unknown>;
    const cards = Array.from({ length: 60 }, (_, index) => ({
      ...template,
      id: `card-${index}`,
      shortLink: `zz${String(index).padStart(6, '0')}`,
      pos: index,
    }));
    http.json('GET', `${API}/boards/${BOARD}/cards`, cards);
    const before = await provider.searchIssues({ limit: 1, cursor: '49' });
    expect(before.ok && before.value).toMatchObject({ nextCursor: '50', truncated: false });
    const atCap = await provider.searchIssues({ limit: 1, cursor: '50' });
    expect(atCap.ok && atCap.value).toMatchObject({ nextCursor: null, truncated: true });
  });

  it('lists comments without the marker', async () => {
    const { provider, http } = await build();
    http.json('GET', `${API}/cards/aB3dE5gH/actions`, fixture('trello', 'comments-ab3de5gh'));
    const comments = await provider.listComments('aB3dE5gH', null);
    expect(comments.ok && comments.value.comments.map((comment) => comment.bodyMd)).toEqual([
      'Looks good to me.',
      'Needs a design pass.',
    ]);
    expect(http.calls[0]?.query.get('filter')).toBe('commentCard');
  });

  it('maps HTTP statuses to error codes and bounds the retry wait', async () => {
    const { provider, http } = await build();
    http.on('GET', `${API}/cards/aB3dE5gH`, () => jsonResponse(403, 'unauthorized permission requested'));
    const forbidden = await provider.getIssue('aB3dE5gH');
    expect(forbidden.ok === false && forbidden.error.code).toBe('forbidden');
    http.on('GET', `${API}/cards/aB3dE5gH`, () => jsonResponse(429, 'slow', { 'retry-after': '5' }));
    const limited = await provider.getIssue('aB3dE5gH');
    expect(limited.ok === false && limited.error.code).toBe('rate_limited');
    http.json('GET', `${API}/cards/aB3dE5gH`, { id: 3 });
    const odd = await provider.getIssue('aB3dE5gH');
    expect(odd.ok === false && odd.error.code).toBe('schema_mismatch');
  });
});

describe('TrelloTicketProvider writes', () => {
  it('creates a card in the default list with label ids and the hidden marker', async () => {
    const { provider, http } = await build();
    http.json('POST', `${API}/cards`, fixture('trello', 'card-created'));
    const created = await provider.createIssue(draft, writeFor(draft));
    expect(created.ok && created.value.externalKey).toBe('kL7mN9pQ');
    expect(created.ok && created.value.renderedBodyMd).toBe('Details here.');
    expect(http.writes).toHaveLength(1);
    expect(http.writes[0]?.body).toEqual({
      idList: 'list-todo',
      name: 'New work',
      desc: 'Details here.\n\n<!-- ambrosio:idem:idem-1 -->',
      idLabels: ['label-ambrosio'],
    });
  });

  it('returns the earlier card carrying the marker instead of creating a second one', async () => {
    const { provider, http } = await build();
    http.json('GET', `${API}/boards/${BOARD}/cards`, fixture('trello', 'board-cards-with-marker'));
    const created = await provider.createIssue(draft, writeFor(draft));
    expect(created.ok && created.value.externalKey).toBe('kL7mN9pQ');
    expect(http.writes).toHaveLength(0);
  });

  it('refuses invalid creates before any request', async () => {
    const { provider, http } = await build();
    const wrong = await provider.createIssue(draft, writeFor({ other: true }));
    expect(wrong.ok === false && wrong.error.code).toBe('approval_invalid');
    const foreign = { ...draft, container: 'ffffffffffffffffffffffff' };
    const board = await provider.createIssue(foreign, writeFor(foreign));
    expect(board.ok === false && board.error.code).toBe('validation_failed');
    const child = { ...draft, parentKey: 'aB3dE5gH' };
    const parent = await provider.createIssue(child, writeFor(child));
    expect(parent.ok === false && parent.error.code).toBe('unsupported');
    const unmapped = { ...draft, fields: { listId: 'list-elsewhere' } };
    const list = await provider.createIssue(unmapped, writeFor(unmapped));
    expect(list.ok === false && list.error.code).toBe('validation_failed');
    expect(http.calls).toHaveLength(0);
  });

  it('answers toggle_off without any request', async () => {
    const { provider, http } = await build({ writesOn: false });
    const result = await provider.createIssue(draft, writeFor(draft));
    expect(result.ok === false && result.error.code).toBe('toggle_off');
    expect(http.calls).toHaveLength(0);
  });

  it('reports an unknown outcome when the response to a create is lost, then finds the card', async () => {
    const { provider, http } = await build();
    http.on('POST', `${API}/cards`, () => new Error('socket closed'));
    const lost = await provider.createIssue(draft, writeFor(draft));
    expect(lost.ok === false && lost.error.code).toBe('unknown_outcome');
    expect(http.writes).toHaveLength(1);
    http.json('GET', `${API}/boards/${BOARD}/cards`, fixture('trello', 'board-cards-with-marker'));
    const found = await provider.findByIdempotencyKey('idem-1', {
      container: BOARD,
      title: 'New work',
      since: '2026-01-15T11:00:00.000Z',
    });
    expect(found.ok && found.value?.kind).toBe('issue');
  });

  it('refuses an update with a stale base revision and sends nothing', async () => {
    const { provider, http } = await build();
    const result = await provider.updateIssue(
      'aB3dE5gH',
      { title: 'Renamed', fields: { baseRev: '2026-01-14T00:00:00.000Z' } },
      writeFor({ kind: 'update', provider: 'trello', externalKey: 'aB3dE5gH', patch: { title: 'Renamed' } }),
    );
    expect(result.ok === false && result.error.code).toBe('conflict');
    expect(result.ok === false && result.error.details?.['reason']).toBe('base_revision_changed');
    expect(http.writes).toHaveLength(0);
  });

  it('updates fields with PUT and refuses placement and custom fields', async () => {
    const { provider, http } = await build();
    http.json('PUT', `${API}/cards/aB3dE5gH`, fixture('trello', 'card-ab3de5gh'));
    const updated = await provider.updateIssue(
      'aB3dE5gH',
      { title: 'Renamed', labels: ['ambrosio', 'web'], fields: { baseRev: '2026-01-15T11:00:00.000Z' } },
      writeFor({
        kind: 'update',
        provider: 'trello',
        externalKey: 'aB3dE5gH',
        patch: { title: 'Renamed', labels: ['ambrosio', 'web'] },
      }),
    );
    expect(updated.ok).toBe(true);
    expect(http.writes[0]?.body).toEqual({
      name: 'Renamed',
      idLabels: ['label-ambrosio', 'label-web'],
    });
    const placement = { kind: 'backlog' } as const;
    const placed = await provider.updateIssue(
      'aB3dE5gH',
      { placement, fields: { baseRev: '2026-01-15T11:00:00.000Z' } },
      writeFor({ kind: 'update', provider: 'trello', externalKey: 'aB3dE5gH', patch: { placement } }),
    );
    expect(placed.ok === false && placed.error.code).toBe('unsupported');
    expect(http.writes).toHaveLength(1);
  });

  it('moves a card to the list mapped for the target category', async () => {
    const { provider, http } = await build();
    http.json('PUT', `${API}/cards/aB3dE5gH`, fixture('trello', 'card-moved-done'));
    const result = await provider.transitionIssue(
      'aB3dE5gH',
      { toCategory: 'done', baseRev: '2026-01-15T11:00:00.000Z' },
      transitionWriteFor('done'),
    );
    expect(result.ok && result.value.statusCategory).toBe('done');
    expect(http.writes[0]?.body).toEqual({ idList: 'list-done' });
  });

  it('refuses a transition whose category maps to several lists or none', async () => {
    const ambiguous = await build({
      map: { ...listStatusMap, 'list-shipped': 'done' },
      lists: 'board-lists',
    });
    const several = await ambiguous.provider.transitionIssue(
      'aB3dE5gH',
      { toCategory: 'done', baseRev: '2026-01-15T11:00:00.000Z' },
      transitionWriteFor('done'),
    );
    expect(several.ok === false && several.error.code).toBe('validation_failed');
    const explicit = await ambiguous.provider.transitionIssue(
      'aB3dE5gH',
      { toCategory: 'done', providerTransitionId: 'list-shipped', baseRev: '2026-01-15T11:00:00.000Z' },
      transitionWriteFor('done', 'list-shipped'),
    );
    expect(explicit.ok === false && explicit.error.code).not.toBe('validation_failed');

    const { provider, http } = await build();
    const none = await provider.transitionIssue(
      'aB3dE5gH',
      { toCategory: 'canceled', baseRev: '2026-01-15T11:00:00.000Z' },
      transitionWriteFor('canceled'),
    );
    expect(none.ok === false && none.error.code).toBe('precondition_failed');
    expect(http.writes).toHaveLength(0);
  });

  it('posts a comment once and returns the earlier comment for a repeated key', async () => {
    const { provider, http } = await build();
    http.json('GET', `${API}/cards/aB3dE5gH/actions`, fixture('trello', 'comments-ab3de5gh'));
    http.json('POST', `${API}/cards/aB3dE5gH/actions/comments`, fixture('trello', 'comment-created'));
    const payload = { kind: 'comment', provider: 'trello', externalKey: 'aB3dE5gH', bodyMd: 'Posted body' };
    const first = await provider.postComment('aB3dE5gH', 'Posted body', writeFor(payload, 'idem-1'));
    expect(first.ok && first.value.externalId).toBe('act005');
    expect(http.writes[0]?.body).toEqual({ text: 'Posted body\n\n<!-- ambrosio:idem:idem-1 -->' });
    const again = await provider.postComment('aB3dE5gH', 'Posted body', writeFor(payload, 'earlier-key'));
    expect(again.ok && again.value.externalId).toBe('act002');
    expect(http.writes).toHaveLength(1);
  });

  it('never repeats a write after a server error and keeps credentials out of logs and errors', async () => {
    const { provider, http, logger } = await build();
    http.on('PUT', `${API}/cards/aB3dE5gH`, () =>
      jsonResponse(502, { message: `bad gateway for ${FAKE_TRELLO_TOKEN} and ${FAKE_TRELLO_KEY}` }),
    );
    const result = await provider.transitionIssue(
      'aB3dE5gH',
      { toCategory: 'done', baseRev: '2026-01-15T11:00:00.000Z' },
      transitionWriteFor('done'),
    );
    expect(result.ok === false && result.error.code).toBe('unknown_outcome');
    expect(http.writes).toHaveLength(1);
    const text = JSON.stringify(result) + logger.lines.join('\n');
    expect(text).not.toContain(FAKE_TRELLO_TOKEN);
    expect(text).not.toContain(FAKE_TRELLO_KEY);
  });
});
