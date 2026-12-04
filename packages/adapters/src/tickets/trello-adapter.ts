// SPDX-License-Identifier: Apache-2.0
// Trello implementation of the ticket provider port: cards are issues, board lists carry the
// status and checklist items are read-only children. Credentials travel in the Authorization
// header only. Writes are gated by the ticket write toggle and an approval receipt bound to the
// exact payload, check the revision they were planned against and look for their idempotency
// marker before anything is sent.

import type {
  TicketCommentPage,
  TicketProviderPort,
  TicketSearchPage,
  TicketWriteContext,
} from '@ambrosio/app-tickets';
import type { Logger } from '@ambrosio/app-kit';
import { appError, err, hashPayload, ok, type Clock, type Result } from '@ambrosio/kernel';
import type {
  CanonicalTicketQuery,
  TicketComment,
  TicketDraft,
  TicketIssue,
  TicketIteration,
  TicketPatch,
  TicketStatusCategory,
  TicketTransition,
} from '@ambrosio/schemas';
import { Type, type Static } from '@sinclair/typebox';

import type { SecretStore } from '../secrets/keychain';

import type { IdempotencyMatch, IdempotencyScope } from './jira/jira-v2-adapter';
import { TicketHttpClient, type TicketAuth } from './ticket-http';
import {
  baseRevisionConflict,
  canonicalTimestamp,
  commentPayloadHash,
  followingPage,
  guardTicketWrite,
  missingBaseRevision,
  parsePageCursor,
  planUpdate,
  revisionText,
  splitIdempotencyMarker,
  TICKET_DEFAULT_PAGE_SIZE,
  transitionPayloadHash,
  withIdempotencyMarker,
  type TicketToggles,
} from './ticket-write-support';

export const TRELLO_PROVIDER_ID = 'trello';
export const TRELLO_BASE_URL = 'https://api.trello.com/1';
export const TRELLO_API_KEY_SECRET = 'trello.apikey';
export const TRELLO_TOKEN_SECRET = 'trello.token';

const CARD_KEY_PATTERN = /^[A-Za-z0-9]{8}$/;
const CHECKLIST_KEY_PATTERN = /^([A-Za-z0-9]{8})#([A-Za-z0-9]{1,40})$/;
const BOARD_ID_PATTERN = /^[A-Za-z0-9]{8,40}$/;
const CARD_FIELDS = 'name,desc,idList,idBoard,labels,dateLastActivity,shortLink,shortUrl,url,pos';

const CheckItemSchema = Type.Object(
  { id: Type.String(), name: Type.String(), state: Type.String() },
  { additionalProperties: true },
);
const CardSchema = Type.Object(
  {
    id: Type.String({ minLength: 1 }),
    name: Type.String(),
    desc: Type.String(),
    idList: Type.String(),
    labels: Type.Array(Type.Object({ name: Type.String() }, { additionalProperties: true })),
    dateLastActivity: Type.String(),
    shortLink: Type.String({ minLength: 1 }),
    shortUrl: Type.Optional(Type.String()),
    url: Type.Optional(Type.String()),
    pos: Type.Optional(Type.Number()),
    checklists: Type.Optional(
      Type.Array(
        Type.Object(
          { id: Type.String(), name: Type.String(), checkItems: Type.Array(CheckItemSchema) },
          { additionalProperties: true },
        ),
      ),
    ),
    members: Type.Optional(
      Type.Array(Type.Object({ fullName: Type.String() }, { additionalProperties: true })),
    ),
  },
  { additionalProperties: true },
);
type TrelloCard = Static<typeof CardSchema>;
const CardListSchema = Type.Array(CardSchema);
const NamedSchema = Type.Array(
  Type.Object({ id: Type.String(), name: Type.String() }, { additionalProperties: true }),
);
const ActionSchema = Type.Object(
  {
    id: Type.String({ minLength: 1 }),
    date: Type.String(),
    data: Type.Object({ text: Type.String() }, { additionalProperties: true }),
    memberCreator: Type.Optional(
      Type.Union([
        Type.Object({ fullName: Type.Optional(Type.String()) }, { additionalProperties: true }),
        Type.Null(),
      ]),
    ),
  },
  { additionalProperties: true },
);
type TrelloAction = Static<typeof ActionSchema>;
const ActionListSchema = Type.Array(ActionSchema);

export type TrelloTicketProviderDeps = {
  readonly baseUrl: string;
  readonly workspaceSlug: string;
  readonly secrets: SecretStore;
  readonly fetchFn: typeof fetch;
  readonly sleep: (ms: number) => Promise<void>;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly boardId: string;
  /** Neutral category of each list on the board, keyed by list id. */
  readonly listStatusMap: Readonly<Record<string, TicketStatusCategory>>;
  readonly toggles: TicketToggles;
};

type ReadCard = { readonly issue: TicketIssue; readonly raw: TrelloCard };

function lower(value: string): string {
  return value.trim().toLowerCase();
}

export class TrelloTicketProvider implements TicketProviderPort {
  readonly provider = TRELLO_PROVIDER_ID;
  private readonly deps: TrelloTicketProviderDeps;
  private readonly http: TicketHttpClient;

  private constructor(deps: TrelloTicketProviderDeps, http: TicketHttpClient) {
    this.deps = deps;
    this.http = http;
  }

  /**
   * Builds a provider and checks every open list on the board against the status map; a list
   * without a category fails with `validation_failed` so no card is read with a guessed status.
   */
  static async create(deps: TrelloTicketProviderDeps): Promise<Result<TrelloTicketProvider>> {
    if (!BOARD_ID_PATTERN.test(deps.boardId)) {
      return err(appError('validation_failed', 'not a valid board id'));
    }
    let provider: TrelloTicketProvider | null = null;
    const http = TicketHttpClient.create({
      label: 'Trello',
      baseUrl: deps.baseUrl,
      authHeaders: () =>
        provider?.authHeaders() ?? Promise.resolve(ok({ headers: {}, secrets: [] })),
      fetchFn: deps.fetchFn,
      sleep: deps.sleep,
      clock: deps.clock,
      logger: deps.logger,
    });
    if (!http.ok) {
      return http;
    }
    provider = new TrelloTicketProvider(deps, http.value);
    const lists = await provider.http.getJson(`/boards/${deps.boardId}/lists`, NamedSchema, {
      fields: 'name',
      filter: 'open',
    });
    if (!lists.ok) {
      return lists;
    }
    const unmapped = lists.value.filter((list) => deps.listStatusMap[list.id] === undefined);
    if (unmapped.length > 0) {
      return err(
        appError('validation_failed', 'some board lists have no status category', {
          lists: unmapped.map((list) => list.name),
        }),
      );
    }
    return ok(provider);
  }

  listIterations(): Promise<Result<readonly TicketIteration[]>> {
    return Promise.resolve(ok([]));
  }

  async getIssue(key: string): Promise<Result<TicketIssue | null>> {
    const parsed = this.parseKey(key);
    if (!parsed.ok) {
      return parsed;
    }
    const card = await this.readCard(parsed.value.card);
    if (!card.ok) {
      return card.error.code === 'not_found' ? ok(null) : card;
    }
    if (parsed.value.item === null) {
      return ok(card.value.issue);
    }
    const item = this.checkItems(card.value).find(
      (candidate) => candidate.externalKey === key,
    );
    return ok(item ?? null);
  }

  async searchIssues(query: CanonicalTicketQuery): Promise<Result<TicketSearchPage>> {
    if (query.container !== undefined && query.container !== this.deps.boardId) {
      return err(appError('validation_failed', 'the container is not this board'));
    }
    const position = parsePageCursor(query.cursor);
    if (!position.ok) {
      return position;
    }
    let matches: TicketIssue[];
    if (query.parentKey !== undefined) {
      const parent = this.parseKey(query.parentKey);
      if (!parent.ok) {
        return parent;
      }
      const card = await this.readCard(parent.value.card);
      if (!card.ok) {
        return card;
      }
      matches = this.checkItems(card.value).filter((issue) => this.matches(issue, query));
    } else {
      const cards = await this.boardCards();
      if (!cards.ok) {
        return cards;
      }
      const ordered = [...cards.value].sort((a, b) => (a.pos ?? 0) - (b.pos ?? 0));
      matches = [];
      for (const raw of ordered) {
        const mapped = this.mapCard(raw);
        if (!mapped.ok) {
          return mapped;
        }
        if (this.matches(mapped.value.issue, query)) {
          matches.push(mapped.value.issue);
        }
      }
    }
    const size = query.limit ?? TICKET_DEFAULT_PAGE_SIZE;
    const start = (position.value.page - 1) * size;
    return ok({
      issues: matches.slice(start, start + size),
      ...followingPage(position.value.page, null, start + size < matches.length),
    });
  }

  async listChildren(parentKey: string, cursor: string | null): Promise<Result<TicketSearchPage>> {
    return this.searchIssues({ parentKey, ...(cursor === null ? {} : { cursor }) });
  }

  async listComments(key: string, cursor: string | null): Promise<Result<TicketCommentPage>> {
    const card = this.requireCardKey(key);
    if (!card.ok) {
      return card;
    }
    const position = parsePageCursor(cursor);
    if (!position.ok) {
      return position;
    }
    const actions = await this.http.getJson(`/cards/${key}/actions`, ActionListSchema, {
      filter: 'commentCard',
      limit: TICKET_DEFAULT_PAGE_SIZE,
      page: position.value.page - 1,
    });
    if (!actions.ok) {
      return actions;
    }
    const comments: TicketComment[] = [];
    for (const action of actions.value) {
      const mapped = this.mapComment(key, action);
      if (!mapped.ok) {
        return mapped;
      }
      comments.push(mapped.value);
    }
    const next = followingPage(
      position.value.page,
      null,
      actions.value.length >= TICKET_DEFAULT_PAGE_SIZE,
    );
    return ok({ comments, nextCursor: next.nextCursor });
  }

  async createIssue(draft: TicketDraft, write: TicketWriteContext): Promise<Result<TicketIssue>> {
    const guarded = guardTicketWrite(this.deps.toggles, write, hashPayload(draft));
    if (!guarded.ok) {
      return guarded;
    }
    if (draft.container !== this.deps.boardId) {
      return err(appError('validation_failed', 'the container is not this board'));
    }
    if (draft.parentKey !== undefined) {
      return err(appError('unsupported', 'checklist items cannot be created as children'));
    }
    if (draft.iterationId !== undefined) {
      return err(appError('unsupported', 'Trello has no iterations'));
    }
    const list = this.targetList(draft.fields['listId']);
    if (!list.ok) {
      return list;
    }
    const earlier = await this.findCardByMarker(write.idempotencyKey);
    if (!earlier.ok) {
      return earlier;
    }
    if (earlier.value !== null) {
      return ok(earlier.value);
    }
    const labels = await this.resolveLabels(draft.labels);
    if (!labels.ok) {
      return labels;
    }
    const created = await this.http.sendJson(
      'POST',
      '/cards',
      {
        idList: list.value,
        name: draft.title,
        desc: withIdempotencyMarker(draft.bodyMd, write.idempotencyKey),
        idLabels: labels.value,
      },
      CardSchema,
    );
    if (!created.ok) {
      return created;
    }
    const mapped = this.mapCard(created.value);
    return mapped.ok
      ? ok(mapped.value.issue)
      : err(
          appError('unknown_outcome', 'the card was created but its answer could not be read', {
            reason: 'unreadable_created_card',
          }),
        );
  }

  async updateIssue(
    key: string,
    patch: TicketPatch,
    write: TicketWriteContext,
  ): Promise<Result<TicketIssue>> {
    const valid = this.requireCardKey(key);
    if (!valid.ok) {
      return valid;
    }
    const plan = planUpdate(TRELLO_PROVIDER_ID, key, patch);
    const guarded = guardTicketWrite(this.deps.toggles, write, hashPayload(plan.payload));
    if (!guarded.ok) {
      return guarded;
    }
    if (revisionText(plan.baseRev) === '') {
      return missingBaseRevision('update', key);
    }
    if (patch.placement !== undefined) {
      return err(appError('unsupported', 'Trello has no iterations'));
    }
    if (Object.keys(plan.planned).length > 0) {
      return err(
        appError('unsupported', 'Trello cards have no custom fields here', {
          fields: Object.keys(plan.planned),
        }),
      );
    }
    const current = await this.readCard(key);
    if (!current.ok) {
      return current;
    }
    const moved = this.checkBaseRevision(key, plan.baseRev, current.value);
    if (!moved.ok) {
      return moved;
    }
    const body: Record<string, unknown> = {};
    if (patch.title !== undefined) {
      body['name'] = patch.title;
    }
    if (patch.bodyMd !== undefined) {
      const marker = splitIdempotencyMarker(current.value.raw.desc).key;
      body['desc'] = marker === null ? patch.bodyMd : withIdempotencyMarker(patch.bodyMd, marker);
    }
    if (patch.labels !== undefined) {
      const labels = await this.resolveLabels(patch.labels);
      if (!labels.ok) {
        return labels;
      }
      body['idLabels'] = labels.value;
    }
    return this.putCard(key, body);
  }

  async transitionIssue(
    key: string,
    transition: TicketTransition,
    write: TicketWriteContext,
  ): Promise<Result<TicketIssue>> {
    const valid = this.requireCardKey(key);
    if (!valid.ok) {
      return valid;
    }
    const guarded = guardTicketWrite(
      this.deps.toggles,
      write,
      transitionPayloadHash(TRELLO_PROVIDER_ID, key, transition),
    );
    if (!guarded.ok) {
      return guarded;
    }
    if (revisionText(transition.baseRev) === '') {
      return missingBaseRevision('transition', key);
    }
    const current = await this.readCard(key);
    if (!current.ok) {
      return current;
    }
    const moved = this.checkBaseRevision(key, transition.baseRev, current.value);
    if (!moved.ok) {
      return moved;
    }
    if (
      transition.providerTransitionId === undefined &&
      current.value.issue.statusCategory === transition.toCategory
    ) {
      return ok(current.value.issue);
    }
    const list = this.resolveList(key, transition);
    if (!list.ok) {
      return list;
    }
    return this.putCard(key, { idList: list.value });
  }

  async postComment(
    key: string,
    bodyMd: string,
    write: TicketWriteContext,
  ): Promise<Result<TicketComment>> {
    const valid = this.requireCardKey(key);
    if (!valid.ok) {
      return valid;
    }
    const guarded = guardTicketWrite(
      this.deps.toggles,
      write,
      commentPayloadHash(TRELLO_PROVIDER_ID, key, bodyMd),
    );
    if (!guarded.ok) {
      return guarded;
    }
    const earlier = await this.findComment(write.idempotencyKey, key);
    if (!earlier.ok) {
      return earlier;
    }
    if (earlier.value !== null) {
      return ok(earlier.value);
    }
    const created = await this.http.sendJson(
      'POST',
      `/cards/${key}/actions/comments`,
      { text: withIdempotencyMarker(bodyMd, write.idempotencyKey) },
      ActionSchema,
    );
    if (!created.ok) {
      return created;
    }
    const mapped = this.mapComment(key, created.value);
    return mapped.ok
      ? mapped
      : err(
          appError('unknown_outcome', 'the comment was created but its answer could not be read', {
            key,
            reason: 'unreadable_created_comment',
          }),
        );
  }

  /**
   * Looks for the result of an earlier write by its idempotency key: with `scope.issueKey` in that
   * card's comments, otherwise among the board's cards whose description carries the marker.
   */
  async findByIdempotencyKey(
    key: string,
    scope?: IdempotencyScope,
  ): Promise<Result<IdempotencyMatch | null>> {
    if (key === '') {
      return err(appError('validation_failed', 'an idempotency key is required'));
    }
    if (scope !== undefined && 'issueKey' in scope) {
      const valid = this.requireCardKey(scope.issueKey);
      if (!valid.ok) {
        return valid;
      }
      const found = await this.findComment(key, scope.issueKey);
      return found.ok
        ? ok(found.value === null ? null : { kind: 'comment', comment: found.value })
        : found;
    }
    if (scope !== undefined && scope.container !== this.deps.boardId) {
      return err(appError('validation_failed', 'the container is not this board'));
    }
    const found = await this.findCardByMarker(key);
    return found.ok ? ok(found.value === null ? null : { kind: 'issue', issue: found.value }) : found;
  }

  private async authHeaders(): Promise<TicketAuth> {
    const apiKey = await this.deps.secrets.get(TRELLO_API_KEY_SECRET);
    if (!apiKey.ok) {
      return apiKey;
    }
    const token = await this.deps.secrets.get(TRELLO_TOKEN_SECRET);
    if (!token.ok) {
      return token;
    }
    if (apiKey.value === null || token.value === null) {
      return err(
        appError('precondition_failed', 'the Trello credentials are not stored for this workspace', {
          workspace: this.deps.workspaceSlug,
        }),
      );
    }
    const keyText = apiKey.value.reveal();
    const tokenText = token.value.reveal();
    return ok({
      headers: {
        Authorization: `OAuth oauth_consumer_key="${keyText}", oauth_token="${tokenText}"`,
      },
      secrets: [keyText, tokenText],
    });
  }

  private parseKey(key: string): Result<{ readonly card: string; readonly item: string | null }> {
    if (CARD_KEY_PATTERN.test(key)) {
      return ok({ card: key, item: null });
    }
    const match = CHECKLIST_KEY_PATTERN.exec(key);
    if (match === null) {
      return err(appError('validation_failed', 'not a valid card key', { key }));
    }
    return ok({ card: match[1] ?? '', item: match[2] ?? '' });
  }

  private requireCardKey(key: string): Result<string> {
    return CARD_KEY_PATTERN.test(key)
      ? ok(key)
      : err(appError('validation_failed', 'not a valid card key', { key }));
  }

  private categoryOf(listId: string): Result<TicketStatusCategory> {
    const category = this.deps.listStatusMap[listId];
    return category === undefined
      ? err(appError('validation_failed', 'the card sits in a list without a status category', { listId }))
      : ok(category);
  }

  private targetList(requested: unknown): Result<string> {
    if (typeof requested === 'string') {
      return this.deps.listStatusMap[requested] === undefined
        ? err(appError('validation_failed', 'the list is not mapped on this board', { listId: requested }))
        : ok(requested);
    }
    const todo = Object.entries(this.deps.listStatusMap).filter(([, category]) => category === 'todo');
    const only = todo[0];
    if (only === undefined || todo.length > 1) {
      return err(
        appError('validation_failed', 'name the list the new card goes to', {
          lists: todo.map(([id]) => id),
        }),
      );
    }
    return ok(only[0]);
  }

  private resolveList(key: string, transition: TicketTransition): Result<string> {
    if (transition.providerTransitionId !== undefined) {
      const listCategory = this.deps.listStatusMap[transition.providerTransitionId];
      if (listCategory === undefined) {
        return err(
          appError('precondition_failed', 'the list is not available on this board', {
            key,
            listId: transition.providerTransitionId,
          }),
        );
      }
      if (listCategory !== transition.toCategory) {
        return err(
          appError('validation_failed', 'the list does not reach the requested category', {
            key,
            listId: transition.providerTransitionId,
            toCategory: transition.toCategory,
          }),
        );
      }
      return ok(transition.providerTransitionId);
    }
    const candidates = Object.entries(this.deps.listStatusMap).filter(
      ([, category]) => category === transition.toCategory,
    );
    const only = candidates[0];
    if (only === undefined) {
      return err(
        appError('precondition_failed', 'no list reaches the requested category', {
          key,
          toCategory: transition.toCategory,
        }),
      );
    }
    if (candidates.length > 1) {
      return err(
        appError('validation_failed', 'several lists reach the category; name one', {
          key,
          toCategory: transition.toCategory,
          listIds: candidates.map(([id]) => id),
        }),
      );
    }
    return ok(only[0]);
  }

  private async resolveLabels(names: readonly string[]): Promise<Result<string[]>> {
    if (names.length === 0) {
      return ok([]);
    }
    const labels = await this.http.getJson(`/boards/${this.deps.boardId}/labels`, NamedSchema, {
      fields: 'name',
      limit: 1000,
    });
    if (!labels.ok) {
      return labels;
    }
    const ids: string[] = [];
    for (const name of names) {
      const found = labels.value.find((label) => lower(label.name) === lower(name));
      if (found === undefined) {
        return err(appError('validation_failed', 'the label does not exist on this board', { label: name }));
      }
      ids.push(found.id);
    }
    return ok(ids);
  }

  private async readCard(key: string): Promise<Result<ReadCard>> {
    const card = await this.http.getJson(`/cards/${key}`, CardSchema, {
      fields: CARD_FIELDS,
      checklists: 'all',
      members: 'true',
      member_fields: 'fullName',
    });
    return card.ok ? this.mapCard(card.value) : card;
  }

  private boardCards(): Promise<Result<TrelloCard[]>> {
    return this.http.getJson(`/boards/${this.deps.boardId}/cards`, CardListSchema, {
      fields: CARD_FIELDS,
      checklists: 'all',
      members: 'true',
      member_fields: 'fullName',
    });
  }

  private async putCard(key: string, body: Record<string, unknown>): Promise<Result<TicketIssue>> {
    const sent = await this.http.sendJson('PUT', `/cards/${key}`, body, CardSchema);
    if (!sent.ok) {
      return sent;
    }
    const mapped = this.mapCard(sent.value);
    return mapped.ok
      ? ok(mapped.value.issue)
      : err(
          appError('unknown_outcome', 'the write was sent but the card could not be read back', {
            key,
            reason: 'read_back_failed',
          }),
        );
  }

  private matches(issue: TicketIssue, query: CanonicalTicketQuery): boolean {
    if (query.keys !== undefined && !query.keys.includes(issue.externalKey)) {
      return false;
    }
    if (
      query.statusCategories !== undefined &&
      query.statusCategories.length > 0 &&
      !query.statusCategories.includes(issue.statusCategory)
    ) {
      return false;
    }
    if (query.labels !== undefined && !query.labels.every((label) => issue.labels.includes(label))) {
      return false;
    }
    if (query.updatedSince !== undefined && issue.updatedAt < query.updatedSince) {
      return false;
    }
    if (query.iterationId !== undefined) {
      return false;
    }
    if (
      query.text !== undefined &&
      !`${issue.title}\n${issue.renderedBodyMd}`.toLowerCase().includes(query.text.toLowerCase())
    ) {
      return false;
    }
    return true;
  }

  private mapCard(raw: TrelloCard): Result<ReadCard> {
    const updated = canonicalTimestamp(raw.dateLastActivity);
    if (!updated.ok) {
      return updated;
    }
    const category = this.categoryOf(raw.idList);
    if (!category.ok) {
      return category;
    }
    return ok({
      raw,
      issue: {
        provider: TRELLO_PROVIDER_ID,
        externalId: raw.id,
        externalKey: raw.shortLink,
        url: raw.shortUrl ?? raw.url ?? null,
        kind: 'card',
        title: raw.name,
        statusCategory: category.value,
        providerStatus: raw.idList,
        parentKey: null,
        labels: raw.labels.map((label) => label.name).filter((name) => name !== ''),
        assignee: raw.members?.[0]?.fullName ?? null,
        iteration: null,
        renderedBodyMd: splitIdempotencyMarker(raw.desc).body,
        updatedAt: updated.value,
        providerMeta: { cardId: raw.id, updated: raw.dateLastActivity, listId: raw.idList },
      },
    });
  }

  private checkItems(card: ReadCard): TicketIssue[] {
    const items: TicketIssue[] = [];
    for (const checklist of card.raw.checklists ?? []) {
      for (const item of checklist.checkItems) {
        items.push({
          provider: TRELLO_PROVIDER_ID,
          externalId: item.id,
          externalKey: `${card.raw.shortLink}#${item.id}`,
          url: card.issue.url,
          kind: 'checklist_item',
          title: item.name,
          statusCategory: item.state === 'complete' ? 'done' : 'todo',
          providerStatus: item.state,
          parentKey: null,
          labels: [],
          assignee: null,
          iteration: null,
          renderedBodyMd: '',
          updatedAt: card.issue.updatedAt,
          providerMeta: { checklistId: checklist.id, cardId: card.raw.id },
        });
      }
    }
    return items;
  }

  private mapComment(key: string, raw: TrelloAction): Result<TicketComment> {
    const created = canonicalTimestamp(raw.date);
    if (!created.ok) {
      return created;
    }
    return ok({
      provider: TRELLO_PROVIDER_ID,
      externalId: raw.id,
      issueKey: key,
      author: raw.memberCreator?.fullName ?? null,
      createdAt: created.value,
      bodyMd: splitIdempotencyMarker(raw.data.text).body,
    });
  }

  private checkBaseRevision(key: string, baseRev: unknown, current: ReadCard): Result<void> {
    const planned = revisionText(baseRev);
    if (planned === current.raw.dateLastActivity || planned === current.issue.updatedAt) {
      return ok(undefined);
    }
    return baseRevisionConflict(key, current.issue.updatedAt);
  }

  private async findComment(key: string, issueKey: string): Promise<Result<TicketComment | null>> {
    let position = parsePageCursor(null);
    for (;;) {
      if (!position.ok) {
        return position;
      }
      const actions = await this.http.getJson(`/cards/${issueKey}/actions`, ActionListSchema, {
        filter: 'commentCard',
        limit: TICKET_DEFAULT_PAGE_SIZE,
        page: position.value.page - 1,
      });
      if (!actions.ok) {
        return actions;
      }
      const found = actions.value.find((action) => splitIdempotencyMarker(action.data.text).key === key);
      if (found !== undefined) {
        return this.mapComment(issueKey, found);
      }
      const next = followingPage(
        position.value.page,
        null,
        actions.value.length >= TICKET_DEFAULT_PAGE_SIZE,
      );
      if (next.truncated) {
        return err(
          appError('unavailable', 'the comment listing was cut short before the marker was found', {
            issueKey,
          }),
        );
      }
      if (next.nextCursor === null) {
        return ok(null);
      }
      position = parsePageCursor(next.nextCursor);
    }
  }

  private async findCardByMarker(key: string): Promise<Result<TicketIssue | null>> {
    const cards = await this.boardCards();
    if (!cards.ok) {
      return cards;
    }
    const found = cards.value.find((card) => splitIdempotencyMarker(card.desc).key === key);
    if (found === undefined) {
      return ok(null);
    }
    const mapped = this.mapCard(found);
    return mapped.ok ? ok(mapped.value.issue) : mapped;
  }
}
