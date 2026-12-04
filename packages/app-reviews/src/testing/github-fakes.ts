// SPDX-License-Identifier: Apache-2.0
// In-memory GitHub port and PR repository for tests.

import type { ApprovalReceipt } from '@ambrosio/app-kit';
import type { Tx } from '@ambrosio/app-kit';
import type { PrBranchSnapshot } from '@ambrosio/domain-reviews';
import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';
import type { PostedReviewPayload } from '@ambrosio/schemas';

import type {
  GithubPrSnapshotData,
  GitHubPort,
  IssueCommentLookup,
  OpenPrListEntry,
  PersistSyncInput,
  PrRef,
  PrRepository,
  SnapshotBatchEntry,
  SnapshotBatchRequest,
  StoredBlockerCommentUnknown,
  StoredPr,
  StoredPrDependency,
  StoredPrEvent,
  TrackReason,
} from '../ports/github';
import { parsePrRef, prRefKey } from '../ports/github';

export type GitHubCallLogEntry = {
  readonly method: string;
  readonly args: readonly unknown[];
};

export type GitHubFailureMode = 'rate_limited' | 'external_failed' | 'timeout';

export class FakeGitHubPort implements GitHubPort {
  private readonly snapshots = new Map<string, GithubPrSnapshotData>();
  private readonly openPrs = new Map<string, readonly OpenPrListEntry[]>();
  private readonly comments = new Map<string, IssueCommentLookup>();
  private readonly repoFailures = new Map<string, GitHubFailureMode>();
  private readonly _calls: GitHubCallLogEntry[] = [];
  private postOutcome: Result<{ readonly commentId: number }> | undefined = undefined;
  private markerLookupOutcome: Result<IssueCommentLookup | null> | undefined = undefined;

  get calls(): readonly GitHubCallLogEntry[] {
    return this._calls;
  }

  private log(method: string, args: readonly unknown[]): void {
    this._calls.push({ method, args });
  }

  seedSnapshot(ref: PrRef, data: GithubPrSnapshotData): void {
    this.snapshots.set(prRefKey(ref), data);
  }

  seedOpenPrs(repo: string, entries: readonly OpenPrListEntry[]): void {
    this.openPrs.set(repo, entries);
  }

  seedComment(ref: PrRef, marker: string, comment: IssueCommentLookup): void {
    this.comments.set(`${prRefKey(ref)}:${marker}`, comment);
  }

  injectFailure(repo: string, mode: GitHubFailureMode): void {
    this.repoFailures.set(repo, mode);
  }

  clearFailures(): void {
    this.repoFailures.clear();
  }

  setPostIssueCommentOutcome(outcome: Result<{ readonly commentId: number }> | undefined): void {
    this.postOutcome = outcome;
  }

  setFindIssueCommentByMarkerOutcome(outcome: Result<IssueCommentLookup | null> | undefined): void {
    this.markerLookupOutcome = outcome;
  }

  private failureForRepo(repo: string): AppError | null {
    const mode = this.repoFailures.get(repo);
    if (mode === undefined) {
      return null;
    }
    if (mode === 'rate_limited') {
      return appError('rate_limited', 'GitHub rate limit');
    }
    if (mode === 'timeout') {
      return appError('timeout', 'GitHub request timed out');
    }
    return appError('external_failed', 'GitHub request failed');
  }

  fetchSnapshotBatch(
    repo: string,
    requests: readonly SnapshotBatchRequest[],
  ): Promise<Result<readonly SnapshotBatchEntry[]>> {
    this.log('fetchSnapshotBatch', [repo, requests]);
    const failure = this.failureForRepo(repo);
    if (failure !== null) {
      return Promise.resolve(err(failure));
    }
    const entries: SnapshotBatchEntry[] = [];
    for (const request of requests) {
      const key = `${repo}#${request.number}`;
      const stored = this.snapshots.get(key);
      if (stored === undefined) {
        return Promise.resolve(err(appError('not_found', `no snapshot seeded for ${key}`)));
      }
      if (request.etag !== null && request.etag === stored.etag) {
        entries.push({ kind: 'not_modified', number: request.number });
        continue;
      }
      entries.push({ kind: 'modified', number: request.number, data: stored });
    }
    return Promise.resolve(ok(entries));
  }

  fetchPr(repo: string, number: number): Promise<Result<GithubPrSnapshotData>> {
    this.log('fetchPr', [repo, number]);
    const failure = this.failureForRepo(repo);
    if (failure !== null) {
      return Promise.resolve(err(failure));
    }
    const stored = this.snapshots.get(`${repo}#${number}`);
    if (stored === undefined) {
      return Promise.resolve(err(appError('not_found', 'PR snapshot not seeded')));
    }
    return Promise.resolve(ok(stored));
  }

  listOpenPrs(repo: string): Promise<Result<readonly OpenPrListEntry[]>> {
    this.log('listOpenPrs', [repo]);
    const failure = this.failureForRepo(repo);
    if (failure !== null) {
      return Promise.resolve(err(failure));
    }
    return Promise.resolve(ok(this.openPrs.get(repo) ?? []));
  }

  findIssueCommentByMarker(ref: PrRef, marker: string): Promise<Result<IssueCommentLookup | null>> {
    this.log('findIssueCommentByMarker', [ref, marker]);
    if (this.markerLookupOutcome !== undefined) {
      return Promise.resolve(this.markerLookupOutcome);
    }
    return Promise.resolve(ok(this.comments.get(`${prRefKey(ref)}:${marker}`) ?? null));
  }

  postIssueComment(
    ref: PrRef,
    body: string,
    receipt: ApprovalReceipt,
  ): Promise<Result<{ readonly commentId: number }>> {
    void receipt;
    this.log('postIssueComment', [ref, body]);
    if (this.postOutcome !== undefined) {
      return Promise.resolve(this.postOutcome);
    }
    const id = this._calls.filter((entry) => entry.method === 'postIssueComment').length;
    return Promise.resolve(ok({ commentId: id }));
  }

  addLabel(ref: PrRef, label: string, receipt: ApprovalReceipt): Promise<Result<void>> {
    void receipt;
    this.log('addLabel', [ref, label]);
    return Promise.resolve(ok(undefined));
  }

  createCommentReview(
    ref: PrRef,
    payload: PostedReviewPayload,
    receipt: ApprovalReceipt,
  ): Promise<Result<{ readonly reviewId: number }>> {
    void receipt;
    this.log('createCommentReview', [ref, payload]);
    if (payload.event !== 'COMMENT') {
      return Promise.resolve(err(appError('forbidden', 'only COMMENT reviews are allowed')));
    }
    return Promise.resolve(ok({ reviewId: 1 }));
  }
}

type PrMutable = {
  id: string;
  repo: string;
  number: number;
  trackReason: TrackReason | null;
  isTracked: boolean;
  etag: string | null;
  nextPollAt: Date | null;
  syncedAt: Date;
  snapshot: StoredPr['snapshot'];
  headSha: string | null;
  baseRef: string | null;
  headRef: string | null;
  mergedAt: Date | null;
  closedAt: Date | null;
  body: string | null;
  ciState: StoredPr['ciState'];
  unresolvedThreads: number;
};

type DependencyMutable = StoredPrDependency;

export class InMemoryPrRepository implements PrRepository {
  private nextPrId = 1;
  private nextDepId = 1;
  private nextEventId = 1;
  private readonly prs = new Map<string, PrMutable>();
  private readonly byRepoNumber = new Map<string, string>();
  private readonly dependencies = new Map<string, DependencyMutable>();
  private readonly events = new Map<string, StoredPrEvent[]>();
  private readonly checks = new Map<string, unknown[]>();
  private readonly reviews = new Map<string, unknown[]>();
  private readonly threads = new Map<string, unknown[]>();
  private readonly blockerUnknowns: StoredBlockerCommentUnknown[] = [];

  allPrs(): readonly StoredPr[] {
    return [...this.prs.values()];
  }

  allDependencies(): readonly StoredPrDependency[] {
    return [...this.dependencies.values()];
  }

  eventsFor(prId: string): readonly StoredPrEvent[] {
    return this.events.get(prId) ?? [];
  }

  threadRowsFor(prId: string): readonly unknown[] {
    return this.threads.get(prId) ?? [];
  }

  blockerCommentUnknowns(): readonly StoredBlockerCommentUnknown[] {
    return this.blockerUnknowns;
  }

  findById(tx: Tx, id: string): Promise<StoredPr | null> {
    void tx;
    return Promise.resolve(this.prs.get(id) ?? null);
  }

  findByRepoNumber(tx: Tx, repo: string, number: number): Promise<StoredPr | null> {
    void tx;
    const id = this.byRepoNumber.get(`${repo}#${number}`);
    if (id === undefined) {
      return Promise.resolve(null);
    }
    return Promise.resolve(this.prs.get(id) ?? null);
  }

  listDueForPoll(tx: Tx, now: Date): Promise<readonly StoredPr[]> {
    void tx;
    return Promise.resolve(
      [...this.prs.values()].filter(
        (pr) => pr.isTracked && pr.nextPollAt !== null && pr.nextPollAt.getTime() <= now.getTime(),
      ),
    );
  }

  listTracked(tx: Tx): Promise<readonly StoredPr[]> {
    void tx;
    return Promise.resolve([...this.prs.values()].filter((pr) => pr.isTracked));
  }

  listBranchSnapshots(tx: Tx): Promise<readonly PrBranchSnapshot[]> {
    void tx;
    const rows: PrBranchSnapshot[] = [];
    for (const pr of this.prs.values()) {
      if (pr.headRef === null || pr.headSha === null || pr.baseRef === null) {
        continue;
      }
      const state = pr.snapshot?.pr.state ?? 'OPEN';
      rows.push({
        ref: `${pr.repo}#${pr.number}`,
        repo: pr.repo,
        number: pr.number,
        state,
        baseRef: pr.baseRef,
        headRef: pr.headRef,
      });
    }
    return Promise.resolve(rows);
  }

  track(
    tx: Tx,
    input: {
      readonly repo: string;
      readonly number: number;
      readonly reason: TrackReason;
      readonly syncedAt: Date;
      readonly nextPollAt: Date | null;
    },
  ): Promise<StoredPr> {
    void tx;
    const existingId = this.byRepoNumber.get(`${input.repo}#${input.number}`);
    if (existingId !== undefined) {
      const existing = this.prs.get(existingId);
      if (existing !== undefined) {
        if (!existing.isTracked) {
          existing.isTracked = true;
          existing.trackReason = input.reason;
          existing.nextPollAt = input.nextPollAt;
        }
        return Promise.resolve(existing);
      }
    }
    const id = String(this.nextPrId++);
    const row: PrMutable = {
      id,
      repo: input.repo,
      number: input.number,
      trackReason: input.reason,
      isTracked: true,
      etag: null,
      nextPollAt: input.nextPollAt,
      syncedAt: input.syncedAt,
      snapshot: null,
      headSha: null,
      baseRef: null,
      headRef: null,
      mergedAt: null,
      closedAt: null,
      body: null,
      ciState: null,
      unresolvedThreads: 0,
    };
    this.prs.set(id, row);
    this.byRepoNumber.set(`${input.repo}#${input.number}`, id);
    return Promise.resolve(row);
  }

  updatePollOnly(
    tx: Tx,
    prId: string,
    input: {
      readonly syncedAt?: Date;
      readonly nextPollAt: Date | null;
      readonly etag?: string;
      readonly isTracked?: boolean;
    },
  ): Promise<void> {
    void tx;
    const row = this.prs.get(prId);
    if (row === undefined) {
      return Promise.resolve();
    }
    if (input.syncedAt !== undefined) {
      row.syncedAt = input.syncedAt;
    }
    row.nextPollAt = input.nextPollAt;
    if (input.etag !== undefined) {
      row.etag = input.etag;
    }
    if (input.isTracked !== undefined) {
      row.isTracked = input.isTracked;
    }
    return Promise.resolve();
  }

  persistSync(tx: Tx, input: PersistSyncInput): Promise<void> {
    void tx;
    const row = this.prs.get(input.prId);
    if (row === undefined) {
      return Promise.resolve();
    }
    row.snapshot = input.snapshot;
    row.headSha = input.headSha;
    row.baseRef = input.baseRef;
    row.headRef = input.headRef;
    row.mergedAt = input.mergedAt;
    row.closedAt = input.closedAt;
    row.body = input.body;
    row.etag = input.etag;
    row.syncedAt = input.syncedAt;
    row.nextPollAt = input.nextPollAt;
    row.isTracked = input.isTracked;
    row.ciState = input.ciState;
    row.unresolvedThreads = input.unresolvedThreads;

    this.checks.set(input.prId, [...input.checks]);
    this.reviews.set(input.prId, [...input.reviews]);
    this.threads.set(input.prId, [...input.threads]);

    const existingDeps = [...this.dependencies.values()].filter(
      (dep) => dep.fromPrId === input.prId,
    );
    for (const dep of existingDeps) {
      this.dependencies.delete(dep.id);
    }
    for (const dep of input.dependencies) {
      const row: StoredPrDependency = 'id' in dep ? dep : { id: String(this.nextDepId++), ...dep };
      this.dependencies.set(row.id, row);
    }

    const storedEvents = this.events.get(input.prId) ?? [];
    for (const event of input.events) {
      storedEvents.push({
        id: String(this.nextEventId++),
        ...event,
      });
    }
    this.events.set(input.prId, storedEvents);
    return Promise.resolve();
  }

  listDependenciesForPr(tx: Tx, fromPrId: string): Promise<readonly StoredPrDependency[]> {
    void tx;
    return Promise.resolve(
      [...this.dependencies.values()].filter((dep) => dep.fromPrId === fromPrId),
    );
  }

  listAllDependencies(tx: Tx): Promise<readonly StoredPrDependency[]> {
    void tx;
    return Promise.resolve([...this.dependencies.values()]);
  }

  findDependencyById(tx: Tx, id: string): Promise<StoredPrDependency | null> {
    void tx;
    return Promise.resolve(this.dependencies.get(id) ?? null);
  }

  insertDependency(tx: Tx, input: Omit<StoredPrDependency, 'id'>): Promise<StoredPrDependency> {
    void tx;
    const id = String(this.nextDepId++);
    const row: StoredPrDependency = { id, ...input };
    this.dependencies.set(id, row);
    return Promise.resolve(row);
  }

  updateDependency(
    tx: Tx,
    id: string,
    patch: Partial<Pick<StoredPrDependency, 'status' | 'toPrId' | 'toRef'>>,
  ): Promise<void> {
    void tx;
    const row = this.dependencies.get(id);
    if (row === undefined) {
      return Promise.resolve();
    }
    this.dependencies.set(id, {
      ...row,
      ...patch,
    });
    return Promise.resolve();
  }

  resolvePrIdByRef(tx: Tx, ref: string): Promise<string | null> {
    void tx;
    const parsed = parsePrRef(ref);
    if (parsed === null) {
      return Promise.resolve(null);
    }
    return Promise.resolve(this.byRepoNumber.get(`${parsed.repo}#${parsed.number}`) ?? null);
  }

  recordBlockerCommentUnknown(
    tx: Tx,
    input: {
      readonly prId: string;
      readonly payloadHash: string;
      readonly approvalId: string;
      readonly recordedAt: Date;
    },
  ): Promise<void> {
    void tx;
    this.blockerUnknowns.push({ ...input });
    return Promise.resolve();
  }
}
