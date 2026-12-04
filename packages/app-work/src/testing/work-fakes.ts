// SPDX-License-Identifier: Apache-2.0
// In-memory work and ticket ports for deterministic tests.

import type { Tx } from '@ambrosio/app-kit';
import { appError, hashPayload, type AppError, type Result, err, ok } from '@ambrosio/kernel';
import type { WorkItem, WorkItemReadiness } from '@ambrosio/domain-work';
import type { CanonicalTicketQuery, Classification } from '@ambrosio/schemas';

import type { TicketKeyPage, TicketReader, TicketSourceSnapshot } from '../ports/ticket-reader';
import type {
  PrLookup,
  ReadinessCheck,
  SnapshotClassifier,
  StoredTicketSourceSnapshot,
  TicketLinkLookup,
  TicketSourceSnapshotRepository,
  WorkItemListFilter,
  WorkItemRepository,
} from '../ports/work-items';

const TERMINAL_STATUSES = new Set<WorkItem['status']>(['done', 'abandoned', 'followed_up']);

export class InMemoryWorkItemRepository implements WorkItemRepository {
  private readonly rows = new Map<string, WorkItem>();
  private runningImplementationRuns = 0;
  private readonly runningByRepo = new Map<string, number>();

  setRunningImplementationRuns(count: number): void {
    this.runningImplementationRuns = count;
  }

  setRunningRunsOnRepo(repo: string, count: number): void {
    this.runningByRepo.set(repo, count);
  }

  all(): readonly WorkItem[] {
    return [...this.rows.values()];
  }

  list(
    tx: Tx,
    workspaceId: string,
    filter: WorkItemListFilter,
  ): Promise<Result<readonly WorkItem[], AppError>> {
    void tx;
    const items = [...this.rows.values()].filter((row) => row.workspaceId === workspaceId);
    if (filter.status === undefined) {
      return Promise.resolve(ok(items));
    }
    return Promise.resolve(ok(items.filter((row) => row.status === filter.status)));
  }

  get(tx: Tx, workspaceId: string, id: string): Promise<Result<WorkItem | null, AppError>> {
    void tx;
    const row = this.rows.get(id);
    if (row === undefined || row.workspaceId !== workspaceId) {
      return Promise.resolve(ok(null));
    }
    return Promise.resolve(ok(row));
  }

  findByExternalKey(tx: Tx, workspaceId: string, externalKey: string): Promise<WorkItem | null> {
    void tx;
    const match = [...this.rows.values()].find(
      (row) => row.workspaceId === workspaceId && row.externalKey === externalKey,
    );
    return Promise.resolve(match ?? null);
  }

  save(tx: Tx, item: WorkItem): Promise<void> {
    void tx;
    this.rows.set(item.id, item);
    return Promise.resolve();
  }

  listQueueCandidates(tx: Tx, workspaceId: string): Promise<Result<readonly WorkItem[], AppError>> {
    void tx;
    const items = [...this.rows.values()].filter(
      (row) => row.workspaceId === workspaceId && !TERMINAL_STATUSES.has(row.status),
    );
    return Promise.resolve(ok(items));
  }

  countRunningImplementationRuns(tx: Tx, workspaceId: string): Promise<number> {
    void tx;
    void workspaceId;
    return Promise.resolve(this.runningImplementationRuns);
  }

  countRunningRunsOnRepo(tx: Tx, workspaceId: string, repo: string | null): Promise<number> {
    void tx;
    void workspaceId;
    if (repo === null) {
      return Promise.resolve(0);
    }
    return Promise.resolve(this.runningByRepo.get(repo) ?? 0);
  }
}

export class InMemoryTicketSourceSnapshotRepository implements TicketSourceSnapshotRepository {
  private readonly rows: StoredTicketSourceSnapshot[] = [];

  all(): readonly StoredTicketSourceSnapshot[] {
    return this.rows;
  }

  insert(tx: Tx, snapshot: StoredTicketSourceSnapshot): Promise<void> {
    void tx;
    this.rows.push(snapshot);
    return Promise.resolve();
  }

  countForWorkItem(tx: Tx, workItemId: string): Promise<number> {
    void tx;
    return Promise.resolve(this.rows.filter((row) => row.workItemId === workItemId).length);
  }
}

export class FakeTicketLinkLookup implements TicketLinkLookup {
  private readonly linked = new Set<string>();

  link(issueKey: string): void {
    this.linked.add(issueKey);
  }

  hasTicketLink(tx: Tx, workspaceId: string, issueKey: string): Promise<boolean> {
    void tx;
    void workspaceId;
    return Promise.resolve(this.linked.has(issueKey));
  }
}

export class FakeReadinessCheck implements ReadinessCheck {
  private readonly reports = new Map<string, WorkItemReadiness>();
  private defaultReport: WorkItemReadiness = {
    definitionOfReady: 'passes',
    missing: [],
    blocking: [],
  };

  setReport(issueKey: string, report: WorkItemReadiness): void {
    this.reports.set(issueKey, report);
  }

  setDefaultReport(report: WorkItemReadiness): void {
    this.defaultReport = report;
  }

  evaluate(
    tx: Tx,
    input: { readonly issueKey: string; readonly providerFields: unknown },
  ): Promise<Result<WorkItemReadiness, AppError>> {
    void tx;
    void input.providerFields;
    return Promise.resolve(ok(this.reports.get(input.issueKey) ?? this.defaultReport));
  }
}

export class FakeSnapshotClassifier implements SnapshotClassifier {
  private classification: Classification;
  private skipped: readonly string[];

  constructor(classification: Classification = 'internal', skippedFields: readonly string[] = []) {
    this.classification = classification;
    this.skipped = skippedFields;
  }

  setClassification(classification: Classification, skippedFields: readonly string[] = []): void {
    this.classification = classification;
    this.skipped = skippedFields;
  }

  classify(
    snapshot: Readonly<{
      readonly providerFields: unknown;
      readonly comments: unknown;
      readonly changelog: unknown;
      readonly links: unknown;
      readonly externalLinks: unknown;
      readonly attachmentsMeta: unknown;
    }>,
  ): Result<
    {
      readonly classification: Classification;
      readonly providerFields: unknown;
      readonly comments: unknown;
      readonly changelog: unknown;
      readonly links: unknown;
      readonly externalLinks: unknown;
      readonly attachmentsMeta: unknown;
      readonly skippedFields: readonly string[];
    },
    AppError
  > {
    const providerFields = stripSkippedFromFields(snapshot.providerFields, this.skipped);
    return ok({
      classification: this.classification,
      providerFields,
      comments: stripSkippedPart(snapshot.comments, 'comments', this.skipped),
      changelog: stripSkippedPart(snapshot.changelog, 'changelog', this.skipped),
      links: stripSkippedPart(snapshot.links, 'links', this.skipped),
      externalLinks: stripSkippedPart(snapshot.externalLinks, 'externalLinks', this.skipped),
      attachmentsMeta: stripSkippedPart(snapshot.attachmentsMeta, 'attachmentsMeta', this.skipped),
      skippedFields: this.skipped,
    });
  }
}

function stripSkippedFromFields(fields: unknown, skipped: readonly string[]): unknown {
  if (skipped.length === 0) {
    return fields;
  }
  if (typeof fields !== 'object' || fields === null || Array.isArray(fields)) {
    return fields;
  }
  const copy = { ...(fields as Record<string, unknown>) };
  for (const name of skipped) {
    delete copy[name];
  }
  return copy;
}

function stripSkippedPart(value: unknown, partName: string, skipped: readonly string[]): unknown {
  if (skipped.includes(partName)) {
    return Array.isArray(value) ? [] : value;
  }
  return value;
}

export class FakePrLookup implements PrLookup {
  private awaitingReview = 0;

  setAwaitingReview(count: number): void {
    this.awaitingReview = count;
  }

  countAgentPrsAwaitingReview(tx: Tx, workspaceId: string): Promise<number> {
    void tx;
    void workspaceId;
    return Promise.resolve(this.awaitingReview);
  }
}

type TicketFixture = {
  readonly title: string;
  readonly snapshot?: Partial<TicketSourceSnapshot>;
};

/** Scriptable reader; keys are plain strings and URLs resolve by their last path segment. */
export class FakeTicketReader implements TicketReader {
  readonly provider: string;
  private readonly issues = new Map<string, TicketFixture>();
  private readonly searchResults = new Map<string, readonly string[]>();
  private readonly childResults = new Map<string, readonly string[]>();
  readonly queries: CanonicalTicketQuery[] = [];
  private readonly baseUrl: string;

  constructor(provider = 'local_md', baseUrl = 'https://issues.example.com/') {
    this.provider = provider;
    this.baseUrl = baseUrl;
  }

  seedIssue(key: string, fixture: TicketFixture): void {
    this.issues.set(key, fixture);
  }

  seedSearch(query: CanonicalTicketQuery, keys: readonly string[]): void {
    this.searchResults.set(hashPayload(query), keys);
  }

  seedChildren(parentKey: string, keys: readonly string[]): void {
    this.childResults.set(parentKey, keys);
  }

  resolveReference(raw: string): Result<string> {
    const trimmed = raw.trim();
    if (/^[A-Za-z0-9][A-Za-z0-9_.#/-]*$/.test(trimmed) && !trimmed.includes('://')) {
      return ok(trimmed);
    }
    if (trimmed.startsWith(this.baseUrl)) {
      const key = trimmed.slice(this.baseUrl.length).split(/[?#]/)[0] ?? '';
      if (key !== '') {
        return ok(key);
      }
    }
    return err(appError('validation_failed', 'reference is not a ticket key or provider URL'));
  }

  getIssue(key: string): Promise<Result<{ readonly key: string; readonly title: string }>> {
    const fixture = this.issues.get(key);
    if (fixture === undefined) {
      return Promise.resolve(err(appError('not_found', 'issue not found')));
    }
    return Promise.resolve(ok({ key, title: fixture.title }));
  }

  snapshotIssue(key: string): Promise<Result<TicketSourceSnapshot>> {
    const fixture = this.issues.get(key);
    if (fixture === undefined) {
      return Promise.resolve(err(appError('not_found', 'issue not found')));
    }
    const fetchedAt = fixture.snapshot?.fetchedAt ?? new Date('2026-01-01T12:00:00.000Z');
    const body = {
      externalKey: key,
      providerFields: fixture.snapshot?.providerFields ?? { summary: fixture.title },
      comments: fixture.snapshot?.comments ?? [],
      changelog: fixture.snapshot?.changelog ?? [],
      links: fixture.snapshot?.links ?? [],
      externalLinks: fixture.snapshot?.externalLinks ?? [],
      attachmentsMeta: fixture.snapshot?.attachmentsMeta ?? [],
    };
    const payloadHash = fixture.snapshot?.payloadHash ?? hashPayload(body);
    return Promise.resolve(
      ok({ provider: this.provider, fetchedAt, payloadHash, ...body }),
    );
  }

  searchIssues(query: CanonicalTicketQuery, cursor: string | null): Promise<Result<TicketKeyPage>> {
    this.queries.push(query);
    if (cursor !== null) {
      return Promise.resolve(ok({ keys: [], nextCursor: null }));
    }
    const keys = this.searchResults.get(hashPayload(query));
    if (keys === undefined) {
      return Promise.resolve(err(appError('external_failed', 'ticket search failed')));
    }
    return Promise.resolve(ok({ keys, nextCursor: null }));
  }

  listChildren(parentKey: string, cursor: string | null): Promise<Result<TicketKeyPage>> {
    if (cursor !== null) {
      return Promise.resolve(ok({ keys: [], nextCursor: null }));
    }
    const keys = this.childResults.get(parentKey);
    if (keys === undefined) {
      return Promise.resolve(err(appError('external_failed', 'child listing failed')));
    }
    return Promise.resolve(ok({ keys, nextCursor: null }));
  }
}
