// SPDX-License-Identifier: Apache-2.0
// PR dependency graph queries, manual edges, and blocker comments.

import type { AppDeps, ApprovalGate, UseCaseContext } from '@ambrosio/app-kit';
import {
  addDependency as addGraphEdge,
  computeBlockedBy,
  criticalPath,
  emptyGraph,
  layerGraph,
  mergeGraphNode,
  nextActions,
  type BlockingReason,
  type LayeredGraph,
  type PrGraph,
  type PrGraphEdge,
} from '@ambrosio/domain-reviews';
import { appError, createEvent, hashPayload, type Result, err, ok } from '@ambrosio/kernel';
import type { PrDependencyKind } from '@ambrosio/schemas';

import type { GitHubPort, PrRepository, StoredPr, StoredPrDependency } from './ports/github';
import { BLOCKER_COMMENT_MARKER, parsePrRef, prRefKey, type PrRef } from './ports/github';
import type { PrSyncService } from './pr-sync';
import { FIRST_TRACK_POLL_DELAY_MS } from './pr-sync';

export type PrGraphPorts = {
  readonly prs: PrRepository;
  readonly github: GitHubPort;
  readonly approvals: ApprovalGate;
  readonly sync: PrSyncService;
};

export type PrGraphView = {
  readonly graph: PrGraph;
  readonly layered: LayeredGraph;
  readonly criticalPath: readonly string[];
  readonly nextActions: readonly string[];
};

export type MergeWarning = {
  readonly edge: StoredPrDependency;
  readonly reason: string;
};

export type BlockerCommentPreview = {
  readonly destination: string;
  readonly body: string;
  readonly payloadHash: string;
};

export type BlockerCommentPostInput = {
  readonly prId: string;
  readonly payloadHash: string;
  readonly approvalId: string | undefined;
};

function prRefFromStored(pr: StoredPr): string {
  return `${pr.repo}#${pr.number}`;
}

function storedToGraphEdge(fromRef: string, dep: StoredPrDependency): PrGraphEdge {
  return {
    from: fromRef,
    kind: dep.kind,
    source: dep.source,
    status: dep.status,
    ...(dep.toRef !== null ? { toPr: dep.toRef } : {}),
    ...(dep.gate !== null ? { gate: dep.gate } : {}),
    ...(dep.environment !== null ? { environment: dep.environment } : {}),
  };
}

function hiddenMarker(): string {
  return `<!-- ${BLOCKER_COMMENT_MARKER} -->`;
}

function buildBlockerBody(reasons: readonly BlockingReason[]): string {
  const lines = reasons.map((reason) => `- ${reason.text}`);
  return ['Blocked by:', ...lines, '', hiddenMarker()].join('\n');
}

function blockerPayload(preview: Omit<BlockerCommentPreview, 'payloadHash'>): unknown {
  return {
    destination: preview.destination,
    body: preview.body,
  };
}

export class PrGraphService {
  private readonly clock: AppDeps['clock'];
  private readonly uow: AppDeps['uow'];
  private readonly events: AppDeps['events'];
  private readonly toggles: AppDeps['toggles'];
  private readonly prs: PrRepository;
  private readonly github: GitHubPort;
  private readonly approvals: ApprovalGate;
  private readonly sync: PrSyncService;

  constructor(deps: AppDeps, ports: PrGraphPorts) {
    this.clock = deps.clock;
    this.uow = deps.uow;
    this.events = deps.events;
    this.toggles = deps.toggles;
    this.prs = ports.prs;
    this.github = ports.github;
    this.approvals = ports.approvals;
    this.sync = ports.sync;
  }

  async getGraph(
    _ctx: UseCaseContext,
    filter?: { readonly repo?: string },
  ): Promise<Result<PrGraphView>> {
    return this.uow.read(async (tx) => {
      const tracked = await this.prs.listTracked(tx);
      const deps = await this.prs.listAllDependencies(tx);
      let graph = emptyGraph();
      for (const pr of tracked) {
        if (filter?.repo !== undefined && pr.repo !== filter.repo) {
          continue;
        }
        const ref = prRefFromStored(pr);
        graph = mergeGraphNode(graph, { kind: 'pr', ref });
      }
      const edges = deps
        .filter((dep) => {
          const from = tracked.find((row) => row.id === dep.fromPrId);
          if (from === undefined) {
            return false;
          }
          if (filter?.repo !== undefined && from.repo !== filter.repo) {
            return false;
          }
          return true;
        })
        .map((dep) => {
          const from = tracked.find((row) => row.id === dep.fromPrId);
          return storedToGraphEdge(from !== undefined ? prRefFromStored(from) : '', dep);
        });
      graph = { ...graph, edges };
      return ok({
        graph,
        layered: layerGraph(graph),
        criticalPath: criticalPath(graph),
        nextActions: nextActions(graph),
      });
    });
  }

  async mergeWarnings(ctx: UseCaseContext, prId: string): Promise<Result<readonly MergeWarning[]>> {
    return this.uow.read(async (tx) => {
      const pr = await this.prs.findById(tx, prId);
      if (pr === null || pr.snapshot === null) {
        return err(appError('not_found', 'PR not found'));
      }
      const deps = await this.prs.listDependenciesForPr(tx, prId);
      const warnings: MergeWarning[] = [];
      for (const dep of deps) {
        if (dep.status !== 'open') {
          continue;
        }
        if (dep.kind !== 'merge_after' && dep.kind !== 'deploy_after') {
          continue;
        }
        const prDeps = deps.map((row) =>
          row.toRef !== null
            ? {
                kind: row.kind,
                to: row.toRef,
                source: row.source,
                status: row.status,
                ...(row.environment !== null ? { environment: row.environment } : {}),
              }
            : {
                kind: row.kind,
                gate: row.gate ?? '',
                source: row.source,
                status: row.status,
                ...(row.environment !== null ? { environment: row.environment } : {}),
              },
        );
        const reasons = computeBlockedBy(pr.snapshot, prDeps);
        const target = dep.toRef ?? dep.gate ?? '';
        const reason = reasons.find((entry) => entry.text.includes(target));
        warnings.push({
          edge: dep,
          reason: reason?.text ?? `${target} blocks merge`,
        });
      }
      return ok(warnings);
    });
  }

  async addDependency(
    ctx: UseCaseContext,
    input: {
      readonly fromPr: string;
      readonly toPr?: string;
      readonly gate?: string;
      readonly kind: PrDependencyKind;
      readonly environment?: string;
    },
  ): Promise<Result<StoredPrDependency>> {
    return this.uow.run(async (tx) => {
      const from = parsePrRef(input.fromPr);
      if (from === null) {
        return err(appError('validation_failed', 'invalid from PR ref'));
      }
      const fromRow = await this.prs.findByRepoNumber(tx, from.repo, from.number);
      if (fromRow === null) {
        return err(appError('not_found', 'from PR is not tracked'));
      }
      let toPrId: string | null = null;
      let toRef: string | null = null;
      if (input.toPr !== undefined) {
        const parsed = parsePrRef(input.toPr);
        if (parsed === null) {
          return err(appError('validation_failed', 'invalid target PR ref'));
        }
        toRef = prRefKey(parsed);
        let target = await this.prs.findByRepoNumber(tx, parsed.repo, parsed.number);
        if (target === null || !target.isTracked) {
          const now = this.clock.now();
          const nextPollAt = new Date(now.getTime() + FIRST_TRACK_POLL_DELAY_MS);
          target = await this.prs.track(tx, {
            repo: parsed.repo,
            number: parsed.number,
            reason: 'manual',
            syncedAt: now,
            nextPollAt,
          });
        }
        toPrId = target.id;
      }
      const graph = await this.buildGraph(tx);
      const candidate: PrGraphEdge = {
        from: prRefFromStored(fromRow),
        kind: input.kind,
        source: 'human',
        status: 'open',
        ...(toRef !== null ? { toPr: toRef } : {}),
        ...(input.gate !== undefined ? { gate: input.gate } : {}),
        ...(input.environment !== undefined ? { environment: input.environment } : {}),
      };
      const added = addGraphEdge(graph, candidate);
      if (!added.ok) {
        return err(added.error);
      }
      const inserted = await this.prs.insertDependency(tx, {
        fromPrId: fromRow.id,
        toPrId,
        toRef,
        gate: input.gate ?? null,
        kind: input.kind,
        environment: input.environment ?? null,
        source: 'human',
        status: 'open',
      });
      await this.events.append(tx, [
        createEvent(
          {
            type: 'pr.dependency_changed',
            aggregate: 'pr',
            aggregateId: fromRow.id,
            payload: { kind: input.kind, to: toRef ?? input.gate ?? null },
            actor: ctx.actor,
          },
          this.clock,
        ),
      ]);
      return ok(inserted);
    });
  }

  async removeDependency(ctx: UseCaseContext, id: string): Promise<Result<void>> {
    return this.uow.run(async (tx) => {
      const dep = await this.prs.findDependencyById(tx, id);
      if (dep === null) {
        return err(appError('not_found', 'dependency not found'));
      }
      await this.prs.updateDependency(tx, id, { status: 'dismissed' });
      await this.events.append(tx, [
        createEvent(
          {
            type: 'pr.dependency_changed',
            aggregate: 'pr',
            aggregateId: dep.fromPrId,
            payload: { dismissed: id },
            actor: ctx.actor,
          },
          this.clock,
        ),
      ]);
      return ok(undefined);
    });
  }

  async bindAgentPlanEdges(
    ctx: UseCaseContext,
    planEdges: readonly PrGraphEdge[],
    openedPrs: Readonly<Record<string, string>>,
  ): Promise<Result<void>> {
    return this.uow.run(async (tx) => {
      for (const edge of planEdges) {
        const fromId = openedPrs[edge.from];
        if (fromId === undefined) {
          continue;
        }
        const toId = edge.toPr !== undefined ? openedPrs[edge.toPr] : undefined;
        await this.prs.insertDependency(tx, {
          fromPrId: fromId,
          toPrId: toId ?? null,
          toRef: edge.toPr ?? null,
          gate: edge.gate ?? null,
          kind: edge.kind,
          environment: edge.environment ?? null,
          source: 'agent_plan',
          status: edge.status,
        });
      }
      await this.events.append(tx, [
        createEvent(
          {
            type: 'pr.dependency_changed',
            aggregate: 'pr',
            aggregateId: 'plan',
            payload: { bound: planEdges.length },
            actor: ctx.actor,
          },
          this.clock,
        ),
      ]);
      return ok(undefined);
    });
  }

  async previewBlockerComment(
    _ctx: UseCaseContext,
    prId: string,
  ): Promise<Result<BlockerCommentPreview>> {
    return this.uow.read(async (tx) => {
      const pr = await this.prs.findById(tx, prId);
      if (pr === null || pr.snapshot === null) {
        return err(appError('not_found', 'PR not found'));
      }
      const deps = await this.prs.listDependenciesForPr(tx, prId);
      const prDeps = deps.map((row) =>
        row.toRef !== null
          ? {
              kind: row.kind,
              to: row.toRef,
              source: row.source,
              status: row.status,
              ...(row.environment !== null ? { environment: row.environment } : {}),
            }
          : {
              kind: row.kind,
              gate: row.gate ?? '',
              source: row.source,
              status: row.status,
              ...(row.environment !== null ? { environment: row.environment } : {}),
            },
      );
      const reasons = computeBlockedBy(pr.snapshot, prDeps);
      const destination = prRefFromStored(pr);
      const body = buildBlockerBody(reasons);
      const preview = { destination, body };
      return ok({
        ...preview,
        payloadHash: hashPayload(blockerPayload(preview)),
      });
    });
  }

  async postBlockerComment(
    ctx: UseCaseContext,
    input: BlockerCommentPostInput,
  ): Promise<Result<{ readonly commentId: number }>> {
    if (!this.toggles.isOn('prsync.commentBlockers')) {
      return err(appError('toggle_off', 'blocker comments are disabled'));
    }
    const preview = await this.previewBlockerComment(ctx, input.prId);
    if (!preview.ok) {
      return preview;
    }
    if (preview.value.payloadHash !== input.payloadHash) {
      return err(appError('stale', 'blocker comment payload changed'));
    }
    const pr = await this.uow.read((tx) => this.prs.findById(tx, input.prId));
    if (pr === null) {
      return err(appError('not_found', 'PR not found'));
    }
    const ref: PrRef = { repo: pr.repo, number: pr.number };
    const existing = await this.github.findIssueCommentByMarker(ref, BLOCKER_COMMENT_MARKER);
    if (!existing.ok) {
      return existing;
    }
    if (existing.value !== null) {
      return ok({ commentId: existing.value.id });
    }
    return this.uow.run(async (tx) => {
      const payload = blockerPayload(preview.value);
      const receipt = await this.approvals.consume(tx, {
        approvalId: input.approvalId,
        action: 'github.comment.blockers',
        payload,
      });
      if (!receipt.ok) {
        return receipt;
      }
      const posted = await this.github.postIssueComment(ref, preview.value.body, receipt.value);
      if (!posted.ok) {
        if (posted.error.code === 'timeout' || posted.error.code === 'unknown_outcome') {
          const approvalId = input.approvalId;
          if (approvalId !== undefined) {
            await this.prs.recordBlockerCommentUnknown(tx, {
              prId: input.prId,
              payloadHash: input.payloadHash,
              approvalId,
              recordedAt: this.clock.now(),
            });
          }
          return err(appError('unknown_outcome', 'blocker comment outcome is unknown'));
        }
        return posted;
      }
      return ok(posted.value);
    });
  }

  private async buildGraph(tx: Parameters<PrRepository['listTracked']>[0]): Promise<PrGraph> {
    const tracked = await this.prs.listTracked(tx);
    const deps = await this.prs.listAllDependencies(tx);
    let graph = emptyGraph();
    for (const pr of tracked) {
      graph = mergeGraphNode(graph, { kind: 'pr', ref: prRefFromStored(pr) });
    }
    const edges = deps.map((dep) => {
      const from = tracked.find((row) => row.id === dep.fromPrId);
      return storedToGraphEdge(from !== undefined ? prRefFromStored(from) : '', dep);
    });
    return { ...graph, edges };
  }
}

export { BLOCKER_COMMENT_MARKER };
