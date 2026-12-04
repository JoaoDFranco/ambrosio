// SPDX-License-Identifier: Apache-2.0
// In-memory ticket provider and persistence fakes with scriptable failures.

import type {
  ApprovalConsumeRequest,
  ApprovalGate,
  ApprovalReceipt,
  Tx,
} from '@ambrosio/app-kit';
import type { BoardFilterCondition, SpecVersion } from '@ambrosio/domain-tickets';
import {
  appError,
  err,
  hashPayload,
  ok,
  toIso,
  type AppError,
  type Iso8601,
  type Result,
} from '@ambrosio/kernel';
import type {
  ApprovalAction,
  CanonicalTicketQuery,
  TicketBoardSummary,
  TicketComment,
  TicketDraft,
  TicketFieldMap,
  TicketIssue,
  TicketIteration,
  TicketOperation,
  TicketPatch,
  TicketTransition,
} from '@ambrosio/schemas';

import type {
  BoardDefaultSink,
  NewTicketOperation,
  TicketBoardLookupPort,
  TicketCommentPage,
  TicketFieldMapPort,
  TicketLink,
  TicketLinkRepository,
  TicketOperationOutcome,
  TicketOperationRepository,
  TicketProviderPort,
  TicketSearchPage,
  TicketSpecVersionRepository,
  TicketWriteContext,
} from '../ports/ticket-provider-port';

export type ProviderCall =
  | { readonly method: 'getIssue'; readonly key: string }
  | { readonly method: 'searchIssues'; readonly query: CanonicalTicketQuery }
  | { readonly method: 'listChildren'; readonly key: string }
  | { readonly method: 'listComments'; readonly key: string }
  | { readonly method: 'createIssue'; readonly draft: TicketDraft; readonly write: TicketWriteContext }
  | {
      readonly method: 'updateIssue';
      readonly key: string;
      readonly patch: TicketPatch;
      readonly write: TicketWriteContext;
    }
  | {
      readonly method: 'transitionIssue';
      readonly key: string;
      readonly transition: TicketTransition;
      readonly write: TicketWriteContext;
    }
  | {
      readonly method: 'postComment';
      readonly key: string;
      readonly bodyMd: string;
      readonly write: TicketWriteContext;
    };

export type FakeProviderOptions = {
  readonly provider?: string;
  readonly now?: () => Date;
};

type BoardScript =
  | { readonly kind: 'ok'; readonly board: TicketBoardSummary }
  | { readonly kind: 'not_found' }
  | { readonly kind: 'forbidden' };

type StoredIssue = {
  issue: TicketIssue;
  readonly createdAt: Iso8601;
  readonly comments: TicketComment[];
};

const DEFAULT_PROVIDER = 'local_md';

/** Scriptable in-memory provider implementing the port and both read capabilities. */
export class FakeTicketProvider
  implements TicketProviderPort, TicketBoardLookupPort, TicketFieldMapPort
{
  readonly provider: string;
  readonly calls: ProviderCall[] = [];
  private readonly now: () => Date;
  private readonly issues = new Map<string, StoredIssue>();
  private readonly counters = new Map<string, number>();
  private readonly boards = new Map<string, BoardScript>();
  private readonly boardFilters = new Map<
    string,
    { kind: TicketBoardSummary['kind']; conditions: readonly BoardFilterCondition[] }
  >();
  private readonly iterations = new Map<string, readonly TicketIteration[]>();
  private readonly fieldMaps = new Map<string, TicketFieldMap>();
  private nextExternalId = 1;
  private timeoutArmed = 0;
  private lostArmed = 0;
  private failArmed: AppError[] = [];

  constructor(options: FakeProviderOptions = {}) {
    this.provider = options.provider ?? DEFAULT_PROVIDER;
    this.now = options.now ?? ((): Date => new Date('2026-01-15T12:00:00.000Z'));
  }

  /** Calls of one method, in order. */
  callsOf<M extends ProviderCall['method']>(
    method: M,
  ): ReadonlyArray<Extract<ProviderCall, { method: M }>> {
    return this.calls.filter(
      (call): call is Extract<ProviderCall, { method: M }> => call.method === method,
    );
  }

  /** Every write call, which is what approvals must precede. */
  get writeCalls(): readonly ProviderCall[] {
    return this.calls.filter(
      (call) =>
        call.method === 'createIssue' ||
        call.method === 'updateIssue' ||
        call.method === 'transitionIssue' ||
        call.method === 'postComment',
    );
  }

  addBoard(board: TicketBoardSummary): void {
    this.boards.set(board.id, { kind: 'ok', board });
  }

  failBoard(boardId: string, kind: 'not_found' | 'forbidden'): void {
    this.boards.set(boardId, { kind });
  }

  setBoardFilter(
    boardId: string,
    filter: { kind: TicketBoardSummary['kind']; conditions: readonly BoardFilterCondition[] },
  ): void {
    this.boardFilters.set(boardId, filter);
  }

  setIterations(boardId: string, iterations: readonly TicketIteration[]): void {
    this.iterations.set(boardId, iterations);
  }

  setFieldMap(map: TicketFieldMap): void {
    this.fieldMaps.set(`${map.container}:${map.kind}`, map);
  }

  /** The next write is applied internally and then reported as `unknown_outcome`. */
  timeoutAfterSend(count = 1): void {
    this.timeoutArmed = count;
  }

  /** The next write is lost before it is applied and reported as `unknown_outcome`. */
  timeoutBeforeSend(count = 1): void {
    this.lostArmed = count;
  }

  /** The next write fails before it is applied. */
  failNextWrite(error: AppError): void {
    this.failArmed.push(error);
  }

  /** Seeds an issue that was created outside the service under test. */
  seedIssue(issue: TicketIssue, createdAt?: Iso8601): void {
    this.issues.set(issue.externalKey, {
      issue,
      createdAt: createdAt ?? issue.updatedAt,
      comments: [],
    });
  }

  issueCount(): number {
    return this.issues.size;
  }

  peek(key: string): TicketIssue | null {
    return this.issues.get(key)?.issue ?? null;
  }

  getIssue(key: string): Promise<Result<TicketIssue | null>> {
    this.calls.push({ method: 'getIssue', key });
    return Promise.resolve(ok(this.issues.get(key)?.issue ?? null));
  }

  searchIssues(query: CanonicalTicketQuery): Promise<Result<TicketSearchPage>> {
    this.calls.push({ method: 'searchIssues', query });
    const text = query.text?.toLowerCase();
    const matches = [...this.issues.values()].filter((stored) => {
      const { issue } = stored;
      if (query.container !== undefined && !issue.externalKey.startsWith(`${query.container}-`)) {
        return false;
      }
      if (query.keys !== undefined && !query.keys.includes(issue.externalKey)) {
        return false;
      }
      if (query.parentKey !== undefined && issue.parentKey !== query.parentKey) {
        return false;
      }
      if (text !== undefined && !issue.title.toLowerCase().includes(text)) {
        return false;
      }
      if (query.updatedSince !== undefined && stored.createdAt < query.updatedSince) {
        return false;
      }
      return true;
    });
    return Promise.resolve(
      ok({ issues: matches.map((stored) => stored.issue), nextCursor: null, truncated: false }),
    );
  }

  listChildren(parentKey: string, cursor: string | null): Promise<Result<TicketSearchPage>> {
    void cursor;
    this.calls.push({ method: 'listChildren', key: parentKey });
    const children = [...this.issues.values()]
      .filter((stored) => stored.issue.parentKey === parentKey)
      .map((stored) => stored.issue);
    return Promise.resolve(ok({ issues: children, nextCursor: null, truncated: false }));
  }

  listComments(key: string, cursor: string | null): Promise<Result<TicketCommentPage>> {
    void cursor;
    this.calls.push({ method: 'listComments', key });
    const stored = this.issues.get(key);
    if (stored === undefined) {
      return Promise.resolve(err(appError('not_found', 'issue not found', { key })));
    }
    return Promise.resolve(ok({ comments: [...stored.comments], nextCursor: null }));
  }

  createIssue(draft: TicketDraft, write: TicketWriteContext): Promise<Result<TicketIssue>> {
    this.calls.push({ method: 'createIssue', draft, write });
    const failure = this.takeFailure();
    if (failure !== null) {
      return Promise.resolve(err(failure));
    }
    const n = (this.counters.get(draft.container) ?? 0) + 1;
    this.counters.set(draft.container, n);
    const key = `${draft.container}-${n}`;
    const externalId = `ext-${this.nextExternalId}`;
    this.nextExternalId += 1;
    const updatedAt = toIso(this.now());
    const iteration = this.resolveIteration(draft.iterationId);
    const issue: TicketIssue = {
      provider: this.provider,
      externalId,
      externalKey: key,
      url: null,
      kind: draft.kind,
      title: draft.title,
      statusCategory: 'todo',
      providerStatus: 'To Do',
      parentKey: draft.parentKey ?? null,
      labels: [...draft.labels],
      assignee: null,
      iteration,
      renderedBodyMd: draft.bodyMd,
      updatedAt,
      providerMeta: { container: draft.container },
    };
    this.issues.set(key, { issue, createdAt: updatedAt, comments: [] });
    return Promise.resolve(this.settleWrite(issue));
  }

  updateIssue(
    key: string,
    patch: TicketPatch,
    write: TicketWriteContext,
  ): Promise<Result<TicketIssue>> {
    this.calls.push({ method: 'updateIssue', key, patch, write });
    const stored = this.issues.get(key);
    if (stored === undefined) {
      return Promise.resolve(err(appError('not_found', 'issue not found', { key })));
    }
    const failure = this.takeFailure();
    if (failure !== null) {
      return Promise.resolve(err(failure));
    }
    let next: TicketIssue = {
      ...stored.issue,
      ...(patch.title === undefined ? {} : { title: patch.title }),
      ...(patch.bodyMd === undefined ? {} : { renderedBodyMd: patch.bodyMd }),
      ...(patch.labels === undefined ? {} : { labels: [...patch.labels] }),
      updatedAt: toIso(this.now()),
    };
    if (patch.placement !== undefined) {
      next = {
        ...next,
        iteration:
          patch.placement.kind === 'iteration'
            ? this.resolveIteration(patch.placement.iterationId)
            : null,
      };
    }
    stored.issue = next;
    return Promise.resolve(this.settleWrite(next));
  }

  transitionIssue(
    key: string,
    transition: TicketTransition,
    write: TicketWriteContext,
  ): Promise<Result<TicketIssue>> {
    this.calls.push({ method: 'transitionIssue', key, transition, write });
    const stored = this.issues.get(key);
    if (stored === undefined) {
      return Promise.resolve(err(appError('not_found', 'issue not found', { key })));
    }
    const failure = this.takeFailure();
    if (failure !== null) {
      return Promise.resolve(err(failure));
    }
    const next: TicketIssue = {
      ...stored.issue,
      statusCategory: transition.toCategory,
      updatedAt: toIso(this.now()),
    };
    stored.issue = next;
    return Promise.resolve(this.settleWrite(next));
  }

  postComment(
    key: string,
    bodyMd: string,
    write: TicketWriteContext,
  ): Promise<Result<TicketComment>> {
    this.calls.push({ method: 'postComment', key, bodyMd, write });
    const stored = this.issues.get(key);
    if (stored === undefined) {
      return Promise.resolve(err(appError('not_found', 'issue not found', { key })));
    }
    const failure = this.takeFailure();
    if (failure !== null) {
      return Promise.resolve(err(failure));
    }
    const comment: TicketComment = {
      provider: this.provider,
      externalId: `cmt-${stored.comments.length + 1}`,
      issueKey: key,
      author: null,
      createdAt: toIso(this.now()),
      bodyMd,
    };
    stored.comments.push(comment);
    return Promise.resolve(this.settleWrite(comment));
  }

  listBoards(container: string): Promise<Result<readonly TicketBoardSummary[]>> {
    const boards: TicketBoardSummary[] = [];
    for (const script of this.boards.values()) {
      if (script.kind === 'ok' && script.board.containers.includes(container)) {
        boards.push(script.board);
      }
    }
    return Promise.resolve(ok(boards));
  }

  getBoard(boardId: string): Promise<Result<TicketBoardSummary>> {
    const script = this.boards.get(boardId);
    if (script === undefined || script.kind === 'not_found') {
      return Promise.resolve(
        err(appError('not_found', 'board not found', { boardId, status: 404 })),
      );
    }
    if (script.kind === 'forbidden') {
      return Promise.resolve(
        err(appError('forbidden', 'board is not accessible', { boardId, status: 403 })),
      );
    }
    return Promise.resolve(ok(script.board));
  }

  boardFilter(boardId: string): Promise<
    Result<{
      readonly kind: TicketBoardSummary['kind'];
      readonly conditions: readonly BoardFilterCondition[];
    }>
  > {
    const filter = this.boardFilters.get(boardId);
    if (filter !== undefined) {
      return Promise.resolve(ok(filter));
    }
    const script = this.boards.get(boardId);
    if (script?.kind !== 'ok') {
      return Promise.resolve(err(appError('not_found', 'board not found', { boardId })));
    }
    return Promise.resolve(ok({ kind: script.board.kind, conditions: [] }));
  }

  listIterations(boardId: string): Promise<Result<readonly TicketIteration[]>> {
    return Promise.resolve(ok(this.iterations.get(boardId) ?? []));
  }

  fieldMap(container: string, kind: string): Promise<Result<TicketFieldMap>> {
    const map = this.fieldMaps.get(`${container}:${kind}`);
    if (map === undefined) {
      return Promise.resolve(err(appError('not_found', 'field map not found', { container, kind })));
    }
    return Promise.resolve(ok(map));
  }

  private resolveIteration(iterationId: string | undefined): TicketIteration | null {
    if (iterationId === undefined) {
      return null;
    }
    for (const list of this.iterations.values()) {
      const found = list.find((candidate) => candidate.id === iterationId);
      if (found !== undefined) {
        return found;
      }
    }
    return { id: iterationId, name: iterationId, state: 'active' };
  }

  private takeFailure(): AppError | null {
    if (this.lostArmed > 0) {
      this.lostArmed -= 1;
      return appError('unknown_outcome', 'the request was lost before the provider applied it');
    }
    return this.failArmed.shift() ?? null;
  }

  private settleWrite<T>(value: T): Result<T> {
    if (this.timeoutArmed > 0) {
      this.timeoutArmed -= 1;
      return err(appError('unknown_outcome', 'the provider did not answer after the request was sent'));
    }
    return ok(value);
  }
}

/** In-memory operation journal; a duplicate idempotency key fails with `conflict`. */
export class InMemoryTicketOperationRepository implements TicketOperationRepository {
  private readonly rows = new Map<string, TicketOperation>();
  readonly responses = new Map<string, unknown>();

  insertPending(tx: Tx, row: NewTicketOperation): Promise<Result<TicketOperation>> {
    void tx;
    for (const existing of this.rows.values()) {
      if (existing.idempotencyKey === row.idempotencyKey) {
        return Promise.resolve(
          err(appError('conflict', 'idempotency key already exists', { key: row.idempotencyKey })),
        );
      }
    }
    const stored: TicketOperation = {
      ...row,
      status: 'pending',
      attempts: 0,
      approvalId: null,
      executedAt: null,
    };
    this.rows.set(row.id, stored);
    return Promise.resolve(ok(stored));
  }

  markInFlight(tx: Tx, id: string, approvalId: string): Promise<Result<void>> {
    void tx;
    const row = this.rows.get(id);
    if (row === undefined) {
      return Promise.resolve(err(appError('not_found', 'operation not found', { id })));
    }
    this.rows.set(id, {
      ...row,
      status: 'in_flight',
      attempts: row.attempts + 1,
      approvalId,
    });
    return Promise.resolve(ok(undefined));
  }

  markOutcome(tx: Tx, id: string, outcome: TicketOperationOutcome): Promise<Result<void>> {
    void tx;
    const row = this.rows.get(id);
    if (row === undefined) {
      return Promise.resolve(err(appError('not_found', 'operation not found', { id })));
    }
    this.rows.set(id, {
      ...row,
      status: outcome.status,
      targetKey: outcome.targetKey ?? row.targetKey,
      executedAt: outcome.executedAt,
    });
    this.responses.set(id, outcome.response);
    return Promise.resolve(ok(undefined));
  }

  get(tx: Tx, id: string): Promise<Result<TicketOperation | null>> {
    void tx;
    return Promise.resolve(ok(this.rows.get(id) ?? null));
  }

  listByPlan(tx: Tx, planId: string): Promise<Result<readonly TicketOperation[]>> {
    void tx;
    return Promise.resolve(ok([...this.rows.values()].filter((row) => row.planId === planId)));
  }

  findByIdempotencyKey(tx: Tx, key: string): Promise<Result<TicketOperation | null>> {
    void tx;
    for (const row of this.rows.values()) {
      if (row.idempotencyKey === key) {
        return Promise.resolve(ok(row));
      }
    }
    return Promise.resolve(ok(null));
  }

  all(): readonly TicketOperation[] {
    return [...this.rows.values()];
  }
}

export class InMemoryTicketLinkRepository implements TicketLinkRepository {
  private readonly links = new Map<string, TicketLink>();

  save(tx: Tx, link: TicketLink): Promise<Result<void>> {
    void tx;
    this.links.set(link.draftId, link);
    return Promise.resolve(ok(undefined));
  }

  getByKey(tx: Tx, provider: string, externalKey: string): Promise<Result<TicketLink | null>> {
    void tx;
    for (const link of this.links.values()) {
      if (link.provider === provider && link.externalKey === externalKey) {
        return Promise.resolve(ok(link));
      }
    }
    return Promise.resolve(ok(null));
  }

  getByDraft(tx: Tx, draftId: string): Promise<Result<TicketLink | null>> {
    void tx;
    return Promise.resolve(ok(this.links.get(draftId) ?? null));
  }
}

export class InMemoryTicketSpecVersionRepository implements TicketSpecVersionRepository {
  private readonly versions = new Map<string, SpecVersion[]>();

  latest(tx: Tx, draftId: string): Promise<Result<SpecVersion | null>> {
    void tx;
    const list = this.versions.get(draftId) ?? [];
    return Promise.resolve(ok(list[list.length - 1] ?? null));
  }

  append(tx: Tx, draftId: string, version: SpecVersion): Promise<Result<void>> {
    void tx;
    this.versions.set(draftId, [...(this.versions.get(draftId) ?? []), version]);
    return Promise.resolve(ok(undefined));
  }

  all(draftId: string): readonly SpecVersion[] {
    return this.versions.get(draftId) ?? [];
  }
}

export class RecordingBoardDefaultSink implements BoardDefaultSink {
  readonly proposals: Array<{ boardId: string; container: string }> = [];

  propose(boardId: string, container: string): Promise<Result<void>> {
    this.proposals.push({ boardId, container });
    return Promise.resolve(ok(undefined));
  }
}

type IssuedApproval = {
  readonly action: ApprovalAction;
  readonly payloadHash: string;
  readonly destination: string;
  used: boolean;
};

/** Approval gate that binds each id to an action, payload hash and destination and allows one use. */
export class BoundApprovalGate implements ApprovalGate {
  readonly consumed: ApprovalConsumeRequest[] = [];
  private readonly issued = new Map<string, IssuedApproval>();
  private nextId = 1;
  private readonly now: () => Date;

  constructor(now: () => Date = (): Date => new Date('2026-01-15T12:00:00.000Z')) {
    this.now = now;
  }

  issue(action: ApprovalAction, payload: unknown, destination: string): string {
    const id = `aaaaaaaa-0000-4000-8000-${String(this.nextId).padStart(12, '0')}`;
    this.nextId += 1;
    this.issued.set(id, { action, payloadHash: hashPayload(payload), destination, used: false });
    return id;
  }

  consume(_tx: Tx, request: ApprovalConsumeRequest): Promise<Result<ApprovalReceipt>> {
    if (request.approvalId === undefined) {
      return Promise.resolve(err(appError('approval_required', 'approval id is required')));
    }
    const approval = this.issued.get(request.approvalId);
    if (approval === undefined) {
      return Promise.resolve(err(appError('approval_invalid', 'approval is unknown')));
    }
    if (approval.used) {
      return Promise.resolve(err(appError('approval_used', 'approval was already consumed')));
    }
    const payloadHash = hashPayload(request.payload);
    if (
      approval.action !== request.action ||
      approval.payloadHash !== payloadHash ||
      approval.destination !== request.binding?.destination
    ) {
      return Promise.resolve(
        err(appError('approval_invalid', 'approval does not match the action, payload or destination')),
      );
    }
    approval.used = true;
    this.consumed.push(request);
    return Promise.resolve(
      ok({ approvalId: request.approvalId, payloadHash, consumedAt: toIso(this.now()) }),
    );
  }
}
