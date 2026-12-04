// SPDX-License-Identifier: Apache-2.0
// Adaptive GitHub PR polling, snapshot persistence, and dependency refresh.

import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import {
  computeBlockedBy,
  deriveCiState,
  diffSnapshots,
  inferStackedEdges,
  nextPollInterval,
  parseDependencyMarkers,
  type DeploymentSignal,
  type PrBranchSnapshot,
  type PrChange,
  type PrGraphEdge,
  type PrSnapshotForDiff,
} from '@ambrosio/domain-reviews';
import {
  appError,
  createEvent,
  toIso,
  type DomainEvent,
  type Result,
  err,
  ok,
} from '@ambrosio/kernel';
import {
  PrSnapshot,
  type PrDependency,
  type PrSnapshot as PrSnapshotType,
} from '@ambrosio/schemas';
import { Value } from '@sinclair/typebox/value';

import type {
  GithubPrSnapshotData,
  GitHubPort,
  PersistSyncDependency,
  PersistSyncInput,
  PollDueFailure,
  PollDueResult,
  PrRepository,
  StoredPr,
  StoredPrDependency,
  TrackReason,
} from './ports/github';
import { SYNC_BACKOFF_SECONDS } from './ports/github';

/** Delay before the first poll after a PR is tracked. */
export const FIRST_TRACK_POLL_DELAY_MS = 1000;

export type PrSyncPorts = {
  readonly github: GitHubPort;
  readonly prs: PrRepository;
};

function parseIsoDate(value: string | null): Date | null {
  if (value === null || value.length === 0) {
    return null;
  }
  return new Date(value);
}

function prRefFromStored(pr: StoredPr): string {
  return `${pr.repo}#${pr.number}`;
}

function snapshotForDiff(data: GithubPrSnapshotData): PrSnapshotForDiff {
  return {
    ...data.snapshot,
    headSha: data.headSha,
    baseRef: data.baseRef,
    headRef: data.headRef,
    mergedAt: data.mergedAt,
    closedAt: data.closedAt,
  };
}

function previousSnapshotForDiff(pr: StoredPr): PrSnapshotForDiff | null {
  if (pr.snapshot === null || pr.headSha === null || pr.baseRef === null || pr.headRef === null) {
    return null;
  }
  return {
    ...pr.snapshot,
    headSha: pr.headSha,
    baseRef: pr.baseRef,
    headRef: pr.headRef,
    mergedAt: pr.mergedAt !== null ? toIso(pr.mergedAt) : null,
    closedAt: pr.closedAt !== null ? toIso(pr.closedAt) : null,
  };
}

function countUnresolvedThreads(data: GithubPrSnapshotData): number {
  return data.threads.filter((thread) => !thread.resolved).length;
}

function markerToStored(
  fromPrId: string,
  edge: ReturnType<typeof parseDependencyMarkers>['edges'][number],
  toPrId: string | null,
): Omit<StoredPrDependency, 'id'> {
  return {
    fromPrId,
    toPrId,
    toRef: edge.to,
    gate: null,
    kind: edge.kind,
    environment: edge.environment,
    source: 'body_marker',
    status: 'open',
  };
}

function stackedToStored(
  fromPrId: string,
  edge: PrGraphEdge,
  toPrId: string | null,
): Omit<StoredPrDependency, 'id'> {
  return {
    fromPrId,
    toPrId,
    toRef: edge.toPr ?? null,
    gate: null,
    kind: 'stacked_on',
    environment: null,
    source: 'inferred',
    status: edge.status,
  };
}

async function resolveToPrId(
  prs: PrRepository,
  tx: Parameters<PrRepository['resolvePrIdByRef']>[0],
  ref: string | undefined,
): Promise<string | null> {
  if (ref === undefined) {
    return null;
  }
  return prs.resolvePrIdByRef(tx, ref);
}

function pollSettings(settings: AppDeps['settings']): Parameters<typeof nextPollInterval>[2] {
  return {
    'prsync.activeIntervalSec': settings.get('prsync.activeIntervalSec'),
    'prsync.idleIntervalMin': settings.get('prsync.idleIntervalMin'),
    'prsync.postMergeDays': settings.get('prsync.postMergeDays'),
  };
}

function pollInputFromData(data: GithubPrSnapshotData): Parameters<typeof nextPollInterval>[0] {
  return {
    state: data.snapshot.pr.state,
    draft: data.snapshot.pr.draft,
    ciState: deriveCiState(data.snapshot),
    reviewDecision: data.snapshot.pr.reviewDecision,
    mergedAt: parseIsoDate(data.mergedAt),
    closedAt: parseIsoDate(data.closedAt),
  };
}

function pollInputFromStored(pr: StoredPr): Parameters<typeof nextPollInterval>[0] {
  const snapshot = pr.snapshot;
  return {
    state: snapshot?.pr.state ?? 'OPEN',
    draft: snapshot?.pr.draft ?? false,
    ciState: pr.ciState ?? 'pending',
    reviewDecision: snapshot?.pr.reviewDecision ?? null,
    mergedAt: pr.mergedAt,
    closedAt: pr.closedAt,
  };
}

function computeNextPollAt(
  pr: StoredPr,
  data: GithubPrSnapshotData | null,
  clock: AppDeps['clock'],
  settings: AppDeps['settings'],
): Date | null {
  const now = clock.now();
  const input = data !== null ? pollInputFromData(data) : pollInputFromStored(pr);
  const seconds = nextPollInterval(input, now, pollSettings(settings));
  if (seconds === null) {
    return null;
  }
  return new Date(now.getTime() + seconds * 1000);
}

function validateSnapshot(raw: unknown): Result<PrSnapshotType> {
  if (!Value.Check(PrSnapshot, raw)) {
    return err(appError('schema_mismatch', 'PR snapshot failed schema validation'));
  }
  return ok(raw);
}

function buildBlockedBySnapshot(
  snapshot: PrSnapshotType,
  dependencies: readonly PersistSyncDependency[],
  deploymentSignals: readonly DeploymentSignal[],
): PrSnapshotType {
  const prDeps: PrDependency[] = dependencies.map((dep) => {
    if (dep.toRef !== null) {
      return {
        kind: dep.kind,
        to: dep.toRef,
        source: dep.source,
        status: dep.status,
        ...(dep.environment !== null ? { environment: dep.environment } : {}),
      };
    }
    return {
      kind: dep.kind,
      gate: dep.gate ?? '',
      source: dep.source,
      status: dep.status,
      ...(dep.environment !== null ? { environment: dep.environment } : {}),
    };
  });
  const blockedBy = computeBlockedBy(snapshot, prDeps, deploymentSignals).map(
    (reason) => reason.text,
  );
  return { ...snapshot, dependencies: prDeps, blockedBy };
}

async function refreshDependencies(
  prs: PrRepository,
  tx: Parameters<PrRepository['listDependenciesForPr']>[0],
  pr: StoredPr,
  data: GithubPrSnapshotData,
  branchSnapshots: readonly PrBranchSnapshot[],
  allStored: readonly StoredPr[],
): Promise<{ readonly rows: readonly PersistSyncDependency[]; readonly changed: boolean }> {
  const fromRef = prRefFromStored(pr);
  const existing = await prs.listDependenciesForPr(tx, pr.id);
  const refreshed: PersistSyncDependency[] = existing.filter(
    (dep) =>
      dep.source !== 'body_marker' && !(dep.source === 'inferred' && dep.kind === 'stacked_on'),
  );
  let changed = false;

  const markerResult = parseDependencyMarkers(data.body, fromRef);
  const markerKeys = new Set(
    markerResult.edges.map((edge) => `${edge.kind}|${edge.to}|${edge.environment ?? ''}`),
  );

  for (const edge of markerResult.edges) {
    const key = `${edge.kind}|${edge.to}|${edge.environment ?? ''}`;
    const prior = existing.find(
      (dep) =>
        dep.source === 'body_marker' &&
        `${dep.kind}|${dep.toRef ?? ''}|${dep.environment ?? ''}` === key,
    );
    const toPrId = await resolveToPrId(prs, tx, edge.to);
    if (prior !== undefined) {
      if (prior.status === 'dismissed') {
        refreshed.push({ ...prior, status: 'open' });
        changed = true;
      } else {
        refreshed.push(prior);
      }
      continue;
    }
    changed = true;
    refreshed.push(markerToStored(pr.id, edge, toPrId));
  }

  for (const prior of existing) {
    if (prior.source !== 'body_marker') {
      continue;
    }
    const key = `${prior.kind}|${prior.toRef ?? ''}|${prior.environment ?? ''}`;
    if (markerKeys.has(key)) {
      continue;
    }
    if (prior.status !== 'open') {
      refreshed.push(prior);
      continue;
    }
    refreshed.push({ ...prior, status: 'dismissed' });
    changed = true;
  }

  const stackedEdges = inferStackedEdges(branchSnapshots).filter((edge) => edge.from === fromRef);
  const stackedKeys = new Set(stackedEdges.map((edge) => edge.toPr ?? ''));

  for (const edge of stackedEdges) {
    const prior = existing.find(
      (dep) =>
        dep.source === 'inferred' && dep.kind === 'stacked_on' && dep.toRef === (edge.toPr ?? null),
    );
    if (prior !== undefined) {
      refreshed.push(prior);
      continue;
    }
    const toPrId = await resolveToPrId(prs, tx, edge.toPr);
    changed = true;
    refreshed.push(stackedToStored(pr.id, edge, toPrId));
  }

  for (const prior of existing) {
    if (prior.source !== 'inferred' || prior.kind !== 'stacked_on') {
      continue;
    }
    if (stackedKeys.has(prior.toRef ?? '')) {
      continue;
    }
    if (prior.status !== 'open') {
      refreshed.push(prior);
      continue;
    }
    const upstream = allStored.find((entry) => prRefFromStored(entry) === prior.toRef);
    const upstreamMerged = upstream?.snapshot?.pr.state === 'MERGED';
    refreshed.push({ ...prior, status: upstreamMerged ? 'satisfied' : 'dismissed' });
    changed = true;
  }

  const satisfiedRows = refreshed.map((row) => {
    if (row.status !== 'open') {
      return row;
    }
    if (row.source === 'human' || row.source === 'agent_plan') {
      return row;
    }
    if (row.kind !== 'merge_after' && row.kind !== 'stacked_on' && row.kind !== 'deploy_after') {
      return row;
    }
    const targetRef = row.toRef;
    if (targetRef === null) {
      return row;
    }
    const target = allStored.find((entry) => prRefFromStored(entry) === targetRef);
    if (
      (row.kind === 'merge_after' || row.kind === 'stacked_on') &&
      target?.snapshot?.pr.state === 'MERGED'
    ) {
      changed = true;
      return { ...row, status: 'satisfied' as const };
    }
    if (row.kind === 'deploy_after') {
      const environment = row.environment ?? 'prod';
      const signal = data.deploymentSignals.find(
        (entry) => entry.ref === targetRef && entry.environment === environment,
      );
      if (signal?.deployed === true && signal.inferred !== true) {
        changed = true;
        return { ...row, status: 'satisfied' as const };
      }
    }
    return row;
  });

  return { rows: satisfiedRows, changed };
}

function domainEventsForChanges(
  pr: StoredPr,
  changes: readonly PrChange[],
  actor: string,
  clock: AppDeps['clock'],
): DomainEvent[] {
  const events: DomainEvent[] = [];
  for (const change of changes) {
    events.push(
      createEvent(
        {
          type: change.kind,
          aggregate: 'pr',
          aggregateId: pr.id,
          payload: { group: change.group, repo: pr.repo, number: pr.number },
          actor,
        },
        clock,
      ),
    );
  }
  return events;
}

export class PrSyncService {
  private readonly clock: AppDeps['clock'];
  private readonly uow: AppDeps['uow'];
  private readonly events: AppDeps['events'];
  private readonly settings: AppDeps['settings'];
  private readonly toggles: AppDeps['toggles'];
  private readonly logger: AppDeps['logger'];
  private readonly github: GitHubPort;
  private readonly prs: PrRepository;

  constructor(deps: AppDeps, ports: PrSyncPorts) {
    this.clock = deps.clock;
    this.uow = deps.uow;
    this.events = deps.events;
    this.settings = deps.settings;
    this.toggles = deps.toggles;
    this.logger = deps.logger;
    this.github = ports.github;
    this.prs = ports.prs;
  }

  async trackPr(
    ctx: UseCaseContext,
    input: { readonly repo: string; readonly number: number; readonly reason: TrackReason },
  ): Promise<Result<StoredPr>> {
    const now = this.clock.now();
    return this.uow.run(async (tx) => {
      const existing = await this.prs.findByRepoNumber(tx, input.repo, input.number);
      if (existing !== null && existing.isTracked) {
        return ok(existing);
      }
      const nextPollAt = new Date(now.getTime() + FIRST_TRACK_POLL_DELAY_MS);
      const tracked = await this.prs.track(tx, {
        repo: input.repo,
        number: input.number,
        reason: input.reason,
        syncedAt: now,
        nextPollAt,
      });
      return ok(tracked);
    });
  }

  async pollDue(ctx: UseCaseContext): Promise<Result<PollDueResult>> {
    if (!this.toggles.isOn('prsync.enabled')) {
      return err(appError('toggle_off', 'PR sync is disabled'));
    }
    const now = this.clock.now();
    const due = await this.uow.read((tx) => this.prs.listDueForPoll(tx, now));
    if (due.length === 0) {
      return ok({ synced: 0, failures: [] });
    }
    const byRepo = new Map<string, StoredPr[]>();
    for (const pr of due) {
      const list = byRepo.get(pr.repo) ?? [];
      list.push(pr);
      byRepo.set(pr.repo, list);
    }
    let synced = 0;
    const failures: PollDueFailure[] = [];
    for (const [repo, prs] of byRepo) {
      const result = await this.syncRepositoryBatch(ctx, repo, prs);
      if (result.ok) {
        synced += result.value.synced;
        failures.push(...result.value.failures);
      } else {
        this.logger.warn('PR repository batch failed', {
          repo,
          code: result.error.code,
        });
        failures.push({ repo, error: result.error });
      }
    }
    return ok({ synced, failures });
  }

  async syncPr(ctx: UseCaseContext, prId: string): Promise<Result<StoredPr>> {
    if (!this.toggles.isOn('prsync.enabled')) {
      return err(appError('toggle_off', 'PR sync is disabled'));
    }
    const pr = await this.uow.read((tx) => this.prs.findById(tx, prId));
    if (pr === null) {
      return err(appError('not_found', 'PR is not tracked'));
    }
    const fetched = await this.github.fetchPr(pr.repo, pr.number);
    if (!fetched.ok) {
      return fetched;
    }
    const applied = await this.applySnapshot(ctx, pr, fetched.value);
    if (!applied.ok) {
      return applied;
    }
    return ok(applied.value);
  }

  private async syncRepositoryBatch(
    ctx: UseCaseContext,
    repo: string,
    prs: readonly StoredPr[],
  ): Promise<Result<{ readonly synced: number; readonly failures: readonly PollDueFailure[] }>> {
    const failures: PollDueFailure[] = [];
    const requests = prs.map((pr) => ({ number: pr.number, etag: pr.etag }));
    const batch = await this.github.fetchSnapshotBatch(repo, requests);
    if (!batch.ok) {
      this.logger.warn('GitHub snapshot batch failed', {
        repo,
        code: batch.error.code,
      });
      failures.push({ repo, error: batch.error });
      const backoff = new Date(this.clock.now().getTime() + SYNC_BACKOFF_SECONDS * 1000);
      await this.uow.run(async (tx) => {
        for (const pr of prs) {
          await this.prs.updatePollOnly(tx, pr.id, { nextPollAt: backoff });
        }
      });
      return ok({ synced: 0, failures });
    }
    let count = 0;
    for (const entry of batch.value) {
      const pr = prs.find((row) => row.number === entry.number);
      if (pr === undefined) {
        continue;
      }
      if (entry.kind === 'not_modified') {
        const nextPollAt = computeNextPollAt(pr, null, this.clock, this.settings);
        await this.uow.run(async (tx) => {
          await this.prs.updatePollOnly(tx, pr.id, {
            syncedAt: this.clock.now(),
            nextPollAt,
            isTracked: nextPollAt !== null,
          });
        });
        continue;
      }
      const applied = await this.applySnapshot(ctx, pr, entry.data);
      if (applied.ok) {
        count += 1;
      } else {
        this.logger.warn('PR snapshot sync failed', {
          repo: pr.repo,
          number: pr.number,
          code: applied.error.code,
        });
        failures.push({ repo: pr.repo, number: pr.number, error: applied.error });
      }
    }
    return ok({ synced: count, failures });
  }

  private async applySnapshot(
    ctx: UseCaseContext,
    pr: StoredPr,
    data: GithubPrSnapshotData,
  ): Promise<Result<StoredPr>> {
    const validated = validateSnapshot(data.snapshot);
    if (!validated.ok) {
      this.logger.warn('PR snapshot failed validation', {
        repo: pr.repo,
        number: pr.number,
      });
      const nextPollAt = computeNextPollAt(pr, null, this.clock, this.settings);
      await this.uow.run(async (tx) => {
        await this.prs.updatePollOnly(tx, pr.id, {
          nextPollAt,
          isTracked: nextPollAt !== null,
        });
      });
      return validated;
    }

    const previous = previousSnapshotForDiff(pr);

    return this.uow.run(async (tx) => {
      const branchSnapshots = await this.prs.listBranchSnapshots(tx);
      const allStored = await this.prs.listTracked(tx);
      const refreshed = await refreshDependencies(
        this.prs,
        tx,
        pr,
        data,
        branchSnapshots,
        allStored,
      );

      const unresolvedThreads = countUnresolvedThreads(data);
      const blocked = buildBlockedBySnapshot(
        validated.value,
        refreshed.rows,
        data.deploymentSignals,
      );
      const snapshotWithMeta: PrSnapshotType = {
        ...blocked,
        pr: {
          ...blocked.pr,
          unresolvedThreads,
          authoredByAgent: pr.trackReason === 'agent',
          workItemExternalKey: blocked.pr.ticketKeys[0] ?? null,
        },
      };

      let changes = diffSnapshots(
        previous,
        snapshotForDiff({ ...data, snapshot: snapshotWithMeta }),
      );
      if (refreshed.changed && !changes.some((change) => change.kind === 'pr.dependency_changed')) {
        const dependencyChange: PrChange = { kind: 'pr.dependency_changed', group: 'dependencies' };
        changes = [...changes, dependencyChange];
      }

      const mergedAt = parseIsoDate(data.mergedAt);
      const closedAt = parseIsoDate(data.closedAt);
      const nextPollAt = computeNextPollAt(pr, data, this.clock, this.settings);
      const isTracked = nextPollAt !== null;

      const persistInput: PersistSyncInput = {
        prId: pr.id,
        snapshot: snapshotWithMeta,
        headSha: data.headSha,
        baseRef: data.baseRef,
        headRef: data.headRef,
        mergedAt,
        closedAt,
        body: data.body,
        etag: data.etag,
        syncedAt: this.clock.now(),
        nextPollAt,
        isTracked,
        ciState: deriveCiState(snapshotWithMeta),
        unresolvedThreads,
        reviews: [...data.reviews],
        threads: [...data.threads],
        checks: [...data.checks],
        events: changes.map((change) => ({
          prId: pr.id,
          kind: change.kind,
          payload: { group: change.group },
          at: this.clock.now(),
        })),
        dependencies: refreshed.rows,
      };

      await this.prs.persistSync(tx, persistInput);
      const domainEvents = domainEventsForChanges(pr, changes, ctx.actor, this.clock);
      if (domainEvents.length > 0) {
        await this.events.append(tx, domainEvents);
      }
      const updated = await this.prs.findById(tx, pr.id);
      if (updated === null) {
        return err(appError('invariant_violated', 'PR row missing after sync'));
      }
      return ok(updated);
    });
  }
}

export { SYNC_BACKOFF_SECONDS as SYNC_BACKOFF };
