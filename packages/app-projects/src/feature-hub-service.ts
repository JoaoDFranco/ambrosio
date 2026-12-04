// SPDX-License-Identifier: Apache-2.0
// Feature hub: artifact matrix, immutable changelog, cited rolling summary and repo-agent affinity.

import type { AppDeps, Tx, UseCaseContext } from '@ambrosio/app-kit';
import { appError, err, ok, toIso, type AppError, type Result } from '@ambrosio/kernel';
import {
  buildFeatureHubSnapshot,
  checkRollingSummary,
  makeChangelogEntry,
  rankAffinity,
  type AffinityRole,
  type ChangelogEntry,
  type FeatureHubSnapshot,
  type ParaProject,
  type RollingSummary,
} from '@ambrosio/domain-projects';

import type {
  AffinityOutcomeInput,
  HubArtifactSources,
  HubSummaryStore,
  ProjectChangelogRepository,
  RepoAgentAffinityRepository,
  RollingSummaryDrafter,
} from './ports/hub';
import type { HandoffPacketRepository, ProjectRepository } from './ports/projects';
import { runResult } from './tx-result';

export type FeatureHubPorts = {
  readonly projects: ProjectRepository;
  readonly sources: HubArtifactSources;
  readonly changelog: ProjectChangelogRepository;
  readonly summaries: HubSummaryStore;
  readonly drafter: RollingSummaryDrafter;
  readonly affinity: RepoAgentAffinityRepository;
  readonly packets: HandoffPacketRepository;
};

export type HandoffBanner = { readonly parkedAt: string; readonly breadcrumbNote: string | null };

export type FeatureHubView = {
  readonly snapshot: FeatureHubSnapshot;
  readonly handoff: HandoffBanner | null;
};

export type ChangeRequest = {
  readonly slug: string;
  readonly kind: string;
  readonly ref: string;
  readonly summary: string;
};

export type AffinityRecommendation = {
  readonly packageKey: string;
  readonly score: number;
};

export class FeatureHubService {
  private readonly deps: AppDeps;
  private readonly ports: FeatureHubPorts;

  constructor(deps: AppDeps, ports: FeatureHubPorts) {
    this.deps = deps;
    this.ports = ports;
  }

  async snapshot(ctx: UseCaseContext, slug: string): Promise<Result<FeatureHubView, AppError>> {
    const loaded = await this.deps.uow.read(async (tx) => {
      const project = await this.requireProject(tx, slug);
      if (!project.ok) return project;
      const summary = await this.ports.summaries.get(tx, project.value.id);
      if (!summary.ok) return summary;
      const packet = await this.ports.packets.get(tx, project.value.id);
      if (!packet.ok) return packet;
      return ok({ project: project.value, summary: summary.value, packet: packet.value });
    });
    if (!loaded.ok) return loaded;
    const { project, summary, packet } = loaded.value;
    const { sources } = this.ports;
    const [tickets, specs, prs, books, packages] = await Promise.all([
      sources.ticketIssues(ctx, project.id),
      sources.specRevisions(ctx, project.id),
      sources.pullRequests(ctx, project.id),
      sources.mountedBooks(ctx, project.id),
      sources.featurePackages(ctx),
    ]);
    if (!tickets.ok) return tickets;
    if (!specs.ok) return specs;
    if (!prs.ok) return prs;
    if (!books.ok) return books;
    if (!packages.ok) return packages;
    const snapshot = buildFeatureHubSnapshot({
      projectId: project.id,
      slug: project.slug,
      tickets: tickets.value,
      specs: specs.value,
      prs: prs.value,
      books: books.value,
      packages: packages.value,
      summary,
    });
    return ok({
      snapshot,
      handoff:
        packet === null
          ? null
          : { parkedAt: packet.parkedAt, breadcrumbNote: packet.breadcrumbNote },
    });
  }

  async recordChange(
    _ctx: UseCaseContext,
    request: ChangeRequest,
  ): Promise<Result<ChangelogEntry, AppError>> {
    const entry = makeChangelogEntry({
      kind: request.kind,
      ref: request.ref,
      summary: request.summary,
      recordedAt: toIso(this.deps.clock.now()),
    });
    if (!entry.ok) return entry;
    return runResult(this.deps.uow, async (tx) => {
      const project = await this.requireProject(tx, request.slug);
      if (!project.ok) return project;
      const appended = await this.ports.changelog.append(tx, project.value.id, entry.value);
      if (!appended.ok) return appended;
      return ok(entry.value);
    });
  }

  async refreshSummary(
    ctx: UseCaseContext,
    slug: string,
  ): Promise<Result<RollingSummary, AppError>> {
    const view = await this.snapshot(ctx, slug);
    if (!view.ok) return view;
    const drafted = await this.ports.drafter.draft(ctx, view.value.snapshot);
    if (!drafted.ok) return drafted;
    const checked = checkRollingSummary(drafted.value, view.value.snapshot);
    if (!checked.ok) return checked;
    return runResult(this.deps.uow, async (tx) => {
      const stored = await this.ports.summaries.put(
        tx,
        view.value.snapshot.projectId,
        checked.value,
      );
      if (!stored.ok) return stored;
      return ok(checked.value);
    });
  }

  async recordAffinityOutcome(
    _ctx: UseCaseContext,
    outcome: AffinityOutcomeInput,
  ): Promise<Result<void, AppError>> {
    if (outcome.repoSlug.trim() === '' || outcome.packageKey.trim() === '') {
      return err(appError('validation_failed', 'repository and package keys must not be empty'));
    }
    const clean: AffinityOutcomeInput = {
      repoSlug: outcome.repoSlug,
      packageKey: outcome.packageKey,
      cleanMerge: outcome.cleanMerge,
      verdictAccepted: outcome.verdictAccepted,
    };
    return runResult(this.deps.uow, (tx) => this.ports.affinity.recordOutcome(tx, clean));
  }

  async recommend(
    _ctx: UseCaseContext,
    repoSlugs: readonly string[],
    role: AffinityRole,
    packageRoles: ReadonlyMap<string, string>,
  ): Promise<Result<readonly AffinityRecommendation[], AppError>> {
    const rows = await this.deps.uow.read(async (tx) => {
      const collected = [];
      for (const repoSlug of [...new Set(repoSlugs)]) {
        const top = await this.ports.affinity.topForRepo(tx, repoSlug);
        if (!top.ok) return top;
        collected.push(...top.value);
      }
      return ok(collected);
    });
    if (!rows.ok) return rows;
    return ok(rankAffinity(rows.value, repoSlugs, role, packageRoles));
  }

  private async requireProject(tx: Tx, slug: string): Promise<Result<ParaProject, AppError>> {
    const found = await this.ports.projects.getBySlug(tx, slug);
    if (!found.ok) return found;
    if (found.value === null) {
      return err(appError('not_found', 'project not found', { slug }));
    }
    return ok(found.value);
  }
}
