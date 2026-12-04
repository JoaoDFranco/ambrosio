// SPDX-License-Identifier: Apache-2.0
// Deterministic in-memory ticket providers for the offline dev mode. The `none` provider is the
// real adapter; every other provider id is served by one shared in-memory tracker that can be
// told to fail its next create, either cleanly or with an unknown outcome, to exercise recovery.

import type {
  TicketCommentPage,
  TicketProviderPort,
  TicketSearchPage,
  TicketWriteContext,
} from '@ambrosio/app-tickets';
import { appError, err, ok, toIso, type Clock, type Result } from '@ambrosio/kernel';
import type {
  CanonicalTicketQuery,
  TicketComment,
  TicketDraft,
  TicketIssue,
  TicketPatch,
  TicketProviderDescriptor,
  TicketTransition,
} from '@ambrosio/schemas';

import type {
  IdempotencyMatch,
  IdempotencyScope,
  TicketProviderHandle,
  TicketProviderRegistry,
  TicketProviderSelection,
} from '../container/adapter-set.js';

import { requireReceipt } from './receipt-check.js';

export type CreateFailure = 'error' | 'unknown_outcome';

type StoredIssue = {
  issue: TicketIssue;
  comments: TicketComment[];
  idempotencyKey: string;
};

const FAKE_KEY_PREFIX = 'DEV';

class FakeTracker {
  private readonly issues = new Map<string, StoredIssue>();
  private readonly commentKeys = new Map<string, TicketComment>();
  private nextNumber = 1;
  private pendingCreateFailure: CreateFailure | null = null;

  private readonly clock: Clock;

  constructor(clock: Clock) {
    this.clock = clock;
  }

  failNextCreate(mode: CreateFailure): void {
    this.pendingCreateFailure = mode;
  }

  get(key: string): TicketIssue | null {
    return this.issues.get(key)?.issue ?? null;
  }

  all(): readonly TicketIssue[] {
    return [...this.issues.values()].map((stored) => stored.issue);
  }

  comments(key: string): readonly TicketComment[] {
    return this.issues.get(key)?.comments ?? [];
  }

  create(provider: string, draft: TicketDraft, write: TicketWriteContext): Result<TicketIssue> {
    const failure = this.pendingCreateFailure;
    this.pendingCreateFailure = null;
    if (failure === 'error') {
      return err(appError('external_failed', 'The ticket tracker rejected the create request'));
    }
    const existing = this.findByKey(write.idempotencyKey);
    if (existing !== null) {
      return ok(existing);
    }
    const number = this.nextNumber;
    this.nextNumber += 1;
    const key = `${FAKE_KEY_PREFIX}-${number}`;
    const issue: TicketIssue = {
      provider,
      externalId: String(number),
      externalKey: key,
      url: null,
      kind: draft.kind,
      title: draft.title,
      statusCategory: 'todo',
      providerStatus: 'To Do',
      parentKey: draft.parentKey ?? null,
      labels: [...draft.labels],
      assignee: null,
      iteration: null,
      renderedBodyMd: draft.bodyMd,
      updatedAt: toIso(this.clock.now()),
      providerMeta: {},
    };
    this.issues.set(key, { issue, comments: [], idempotencyKey: write.idempotencyKey });
    if (failure === 'unknown_outcome') {
      return err(
        appError('unknown_outcome', 'The ticket tracker may have created the issue', {
          idempotencyKey: write.idempotencyKey,
        }),
      );
    }
    return ok(issue);
  }

  update(key: string, patch: TicketPatch): Result<TicketIssue> {
    const stored = this.issues.get(key);
    if (stored === undefined) {
      return err(appError('not_found', 'Ticket not found', { key }));
    }
    const next: TicketIssue = {
      ...stored.issue,
      title: patch.title ?? stored.issue.title,
      renderedBodyMd: patch.bodyMd ?? stored.issue.renderedBodyMd,
      labels: patch.labels === undefined ? stored.issue.labels : [...patch.labels],
      updatedAt: toIso(this.clock.now()),
    };
    stored.issue = next;
    return ok(next);
  }

  transition(key: string, transition: TicketTransition): Result<TicketIssue> {
    const stored = this.issues.get(key);
    if (stored === undefined) {
      return err(appError('not_found', 'Ticket not found', { key }));
    }
    const next: TicketIssue = {
      ...stored.issue,
      statusCategory: transition.toCategory,
      providerStatus: transition.toCategory,
      updatedAt: toIso(this.clock.now()),
    };
    stored.issue = next;
    return ok(next);
  }

  comment(key: string, bodyMd: string, write: TicketWriteContext): Result<TicketComment> {
    const stored = this.issues.get(key);
    if (stored === undefined) {
      return err(appError('not_found', 'Ticket not found', { key }));
    }
    const existing = this.commentKeys.get(write.idempotencyKey);
    if (existing !== undefined) {
      return ok(existing);
    }
    const comment: TicketComment = {
      provider: stored.issue.provider,
      externalId: `${key}-c${stored.comments.length + 1}`,
      issueKey: key,
      author: 'dev-user',
      createdAt: toIso(this.clock.now()),
      bodyMd,
    };
    stored.comments.push(comment);
    this.commentKeys.set(write.idempotencyKey, comment);
    return ok(comment);
  }

  findByKey(idempotencyKey: string): TicketIssue | null {
    for (const stored of this.issues.values()) {
      if (stored.idempotencyKey === idempotencyKey) {
        return stored.issue;
      }
    }
    return null;
  }

  findComment(idempotencyKey: string): TicketComment | null {
    return this.commentKeys.get(idempotencyKey) ?? null;
  }
}

function matches(issue: TicketIssue, query: CanonicalTicketQuery): boolean {
  if (query.keys !== undefined && !query.keys.includes(issue.externalKey)) {
    return false;
  }
  if (query.parentKey !== undefined && issue.parentKey !== query.parentKey) {
    return false;
  }
  if (
    query.statusCategories !== undefined &&
    !query.statusCategories.includes(issue.statusCategory)
  ) {
    return false;
  }
  if (query.labels !== undefined && !query.labels.every((label) => issue.labels.includes(label))) {
    return false;
  }
  if (query.text !== undefined) {
    const needle = query.text.toLowerCase();
    if (!`${issue.title}\n${issue.renderedBodyMd}`.toLowerCase().includes(needle)) {
      return false;
    }
  }
  return query.updatedSince === undefined || issue.updatedAt >= query.updatedSince;
}

class FakeTicketProvider implements TicketProviderPort {
  readonly provider: string;
  private readonly tracker: FakeTracker;

  constructor(provider: string, tracker: FakeTracker) {
    this.provider = provider;
    this.tracker = tracker;
  }

  getIssue(key: string): Promise<Result<TicketIssue | null>> {
    return Promise.resolve(ok(this.tracker.get(key)));
  }

  searchIssues(query: CanonicalTicketQuery): Promise<Result<TicketSearchPage>> {
    const limit = query.limit ?? 50;
    const issues = this.tracker.all().filter((issue) => matches(issue, query));
    return Promise.resolve(
      ok({ issues: issues.slice(0, limit), nextCursor: null, truncated: issues.length > limit }),
    );
  }

  listChildren(parentKey: string, cursor: string | null): Promise<Result<TicketSearchPage>> {
    void cursor;
    return this.searchIssues({ parentKey });
  }

  listComments(key: string, cursor: string | null): Promise<Result<TicketCommentPage>> {
    void cursor;
    return Promise.resolve(ok({ comments: this.tracker.comments(key), nextCursor: null }));
  }

  createIssue(draft: TicketDraft, write: TicketWriteContext): Promise<Result<TicketIssue>> {
    const accepted = requireReceipt(write.receipt);
    if (!accepted.ok) {
      return Promise.resolve(accepted);
    }
    return Promise.resolve(this.tracker.create(this.provider, draft, write));
  }

  updateIssue(
    key: string,
    patch: TicketPatch,
    write: TicketWriteContext,
  ): Promise<Result<TicketIssue>> {
    const accepted = requireReceipt(write.receipt);
    if (!accepted.ok) {
      return Promise.resolve(accepted);
    }
    return Promise.resolve(this.tracker.update(key, patch));
  }

  transitionIssue(
    key: string,
    transition: TicketTransition,
    write: TicketWriteContext,
  ): Promise<Result<TicketIssue>> {
    const accepted = requireReceipt(write.receipt);
    if (!accepted.ok) {
      return Promise.resolve(accepted);
    }
    return Promise.resolve(this.tracker.transition(key, transition));
  }

  postComment(
    key: string,
    bodyMd: string,
    write: TicketWriteContext,
  ): Promise<Result<TicketComment>> {
    const accepted = requireReceipt(write.receipt);
    if (!accepted.ok) {
      return Promise.resolve(accepted);
    }
    return Promise.resolve(this.tracker.comment(key, bodyMd, write));
  }
}

/**
 * Serves every provider id from one in-memory tracker, except `none`, which is the production
 * provider reached through the registry given at construction.
 */
export class FakeTicketProviders implements TicketProviderRegistry {
  private readonly tracker: FakeTracker;
  private readonly real: TicketProviderRegistry;

  constructor(clock: Clock, real: TicketProviderRegistry) {
    this.tracker = new FakeTracker(clock);
    this.real = real;
  }

  /** The next create fails; `unknown_outcome` still stores the issue so recovery can find it. */
  failNextCreate(mode: CreateFailure): void {
    this.tracker.failNextCreate(mode);
  }

  list(): readonly TicketProviderDescriptor[] {
    return this.real.list();
  }

  describe(id: string): TicketProviderDescriptor | null {
    return this.real.describe(id);
  }

  create(selection: TicketProviderSelection): Promise<Result<TicketProviderHandle>> {
    const descriptor = this.describe(selection.id);
    if (descriptor === null) {
      return Promise.resolve(
        err(appError('validation_failed', 'Unknown ticket provider', { id: selection.id })),
      );
    }
    if (selection.id === 'none') {
      return this.real.create(selection);
    }
    const tracker = this.tracker;
    return Promise.resolve(
      ok({
        descriptor,
        provider: new FakeTicketProvider(selection.id, tracker),
        boards: null,
        fieldMaps: null,
        reader: null,
        recovery: {
          findByIdempotencyKey: (
            key: string,
            scope?: IdempotencyScope,
          ): Promise<Result<IdempotencyMatch | null>> => {
            void scope;
            const issue = tracker.findByKey(key);
            if (issue !== null) {
              return Promise.resolve(ok({ kind: 'issue', issue }));
            }
            const comment = tracker.findComment(key);
            return Promise.resolve(ok(comment === null ? null : { kind: 'comment', comment }));
          },
        },
      }),
    );
  }
}
