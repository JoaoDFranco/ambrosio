// SPDX-License-Identifier: Apache-2.0
// Project lifecycle: create, configure, archive, repo attach, park and resume, focus and WIP.

import type { AppDeps, Tx, UseCaseContext } from '@ambrosio/app-kit';
import {
  appError,
  createEvent,
  err,
  formatPrefixedId,
  ok,
  toIso,
  type AppError,
  type Result,
} from '@ambrosio/kernel';
import {
  TEMPLATE_PRESETS,
  archiveProject,
  assertStudyProvider,
  buildContextResumePacket,
  createProject,
  evaluateIntervention,
  wipWarning,
  type ContextResumePacket,
  type ParaProject,
  type ProjectNotice,
  type ProjectTemplate,
  type ResumeView,
  type Section,
} from '@ambrosio/domain-projects';
import {
  ParaProjectSchema,
  ProjectSlugSchema,
  ProjectTemplateSchema,
  TicketProviderIdSchema,
  validate,
  type TeamRoutingMode,
} from '@ambrosio/schemas';

import type { ProjectChangelogRepository } from './ports/hub';
import type {
  ActiveRunCounter,
  AttentionSink,
  HandoffPacketRepository,
  HandoffStateSources,
  ProjectRepository,
  ProjectSettings,
  RepoRegistry,
} from './ports/projects';
import { ProjectResumeReader } from './project-resume-reader';
import { runResult } from './tx-result';

export type ProjectLifecyclePorts = {
  readonly projects: ProjectRepository;
  readonly repos: RepoRegistry;
  readonly packets: HandoffPacketRepository;
  readonly changelog: ProjectChangelogRepository;
  readonly sources: HandoffStateSources;
  readonly runs: ActiveRunCounter;
  readonly attention: AttentionSink;
};

export type CreateProjectRequest = {
  readonly slug: string;
  readonly title: string;
  readonly template: ProjectTemplate;
  readonly ticketProvider?: string;
};

export type ProjectOverrides = {
  readonly title?: string;
  readonly ticketProvider?: string;
  readonly teamRoutingMode?: TeamRoutingMode;
  readonly stages?: readonly string[];
  readonly integrations?: Readonly<Record<string, boolean>>;
};

export type NoticeOutcome =
  | { readonly delivered: true }
  | { readonly delivered: false; readonly reason: 'intervention_policy' | 'focus_mode' };

export type WipStatus = { readonly activeFeatureRuns: number; readonly warning: boolean };

function sectionOf<T>(result: Result<T, AppError>): Section<T> {
  return result.ok
    ? { state: 'ok', value: result.value }
    : { state: 'unavailable', reason: result.error.message };
}

async function settle<T>(call: () => Promise<Result<T, AppError>>): Promise<Result<T, AppError>> {
  try {
    return await call();
  } catch (error) {
    return err(
      appError('unavailable', error instanceof Error ? error.message : 'source call failed'),
    );
  }
}

export class ProjectLifecycleService {
  private readonly deps: AppDeps;
  private readonly ports: ProjectLifecyclePorts;
  private readonly reader: ProjectResumeReader;

  constructor(deps: AppDeps, ports: ProjectLifecyclePorts) {
    this.deps = deps;
    this.ports = ports;
    this.reader = new ProjectResumeReader({
      uow: deps.uow,
      projects: ports.projects,
      packets: ports.packets,
      changelog: ports.changelog,
    });
  }

  async create(
    ctx: UseCaseContext,
    request: CreateProjectRequest,
  ): Promise<Result<ParaProject, AppError>> {
    const slugCheck = validate(ProjectSlugSchema, request.slug);
    if (!slugCheck.ok) return slugCheck;
    const template = validate(ProjectTemplateSchema, request.template);
    if (!template.ok) return template;
    if (request.ticketProvider !== undefined) {
      const provider = validate(TicketProviderIdSchema, request.ticketProvider);
      if (!provider.ok) return provider;
    }
    const { clock, ids, events, settings } = this.deps;
    const built = createProject({
      id: formatPrefixedId('project', ids.next()),
      slug: request.slug,
      title: request.title,
      template: template.value,
      ...(request.ticketProvider === undefined ? {} : { ticketProvider: request.ticketProvider }),
      defaultProvider: settings.get('tickets.provider'),
    });
    if (!built.ok) return built;
    const project = built.value;
    const shape = validate(ParaProjectSchema, project);
    if (!shape.ok) return shape;
    const preset = TEMPLATE_PRESETS[project.template];
    const projectSettings: ProjectSettings = {
      stages: preset.stages,
      integrations: {},
      featureTag: preset.featureTag ? `feature:${project.slug}` : null,
    };
    return runResult(this.deps.uow, async (tx) => {
      const existing = await this.ports.projects.getBySlug(tx, project.slug);
      if (!existing.ok) return existing;
      if (existing.value !== null) {
        return err(appError('conflict', 'a project with this slug already exists', { slug: project.slug }));
      }
      const inserted = await this.ports.projects.insert(tx, project, projectSettings);
      if (!inserted.ok) return inserted;
      await events.append(tx, [
        createEvent(
          {
            type: 'project.created',
            aggregate: 'project',
            aggregateId: project.id,
            payload: {
              workspaceId: ctx.workspaceId,
              projectId: project.id,
              slug: project.slug,
              template: project.template,
            },
            actor: ctx.actor,
          },
          clock,
        ),
      ]);
      return ok(project);
    });
  }

  async configure(
    _ctx: UseCaseContext,
    slug: string,
    overrides: ProjectOverrides,
  ): Promise<Result<ParaProject, AppError>> {
    if (overrides.ticketProvider !== undefined) {
      const provider = validate(TicketProviderIdSchema, overrides.ticketProvider);
      if (!provider.ok) return provider;
    }
    return runResult(this.deps.uow, async (tx) => {
      const found = await this.requireProject(tx, slug);
      if (!found.ok) return found;
      const current = found.value;
      if (current.archivedAt !== null) {
        return err(appError('precondition_failed', 'archived projects cannot be configured'));
      }
      if (overrides.title !== undefined && overrides.title.trim() === '') {
        return err(appError('validation_failed', 'project title must not be empty'));
      }
      const next: ParaProject = {
        ...current,
        title: overrides.title ?? current.title,
        ticketProvider: overrides.ticketProvider ?? current.ticketProvider,
        teamRoutingMode: overrides.teamRoutingMode ?? current.teamRoutingMode,
      };
      const providerCheck = assertStudyProvider(next);
      if (!providerCheck.ok) return providerCheck;
      const updated = await this.ports.projects.update(tx, next);
      if (!updated.ok) return updated;
      if (overrides.stages !== undefined || overrides.integrations !== undefined) {
        const previous = await this.ports.projects.getSettings(tx, current.id);
        if (!previous.ok) return previous;
        const saved = await this.ports.projects.saveSettings(tx, current.id, {
          ...previous.value,
          stages: overrides.stages ?? previous.value.stages,
          integrations: overrides.integrations ?? previous.value.integrations,
        });
        if (!saved.ok) return saved;
      }
      return ok(next);
    });
  }

  async attachRepo(
    _ctx: UseCaseContext,
    slug: string,
    repoSlug: string,
  ): Promise<Result<void, AppError>> {
    return runResult(this.deps.uow, async (tx) => {
      const found = await this.requireProject(tx, slug);
      if (!found.ok) return found;
      const known = await this.ports.repos.exists(tx, repoSlug);
      if (!known.ok) return known;
      if (!known.value) {
        return err(appError('not_found', 'repository is not in the registry', { repoSlug }));
      }
      return this.ports.projects.attachRepo(tx, found.value.id, repoSlug);
    });
  }

  async archive(_ctx: UseCaseContext, slug: string): Promise<Result<ParaProject, AppError>> {
    return runResult(this.deps.uow, async (tx) => {
      const found = await this.requireProject(tx, slug);
      if (!found.ok) return found;
      if (found.value.archivedAt !== null) return ok(found.value);
      const archived = archiveProject(found.value, this.deps.clock.now());
      const updated = await this.ports.projects.update(tx, archived);
      if (!updated.ok) return updated;
      return ok(archived);
    });
  }

  async park(
    ctx: UseCaseContext,
    slug: string,
    breadcrumb?: string,
  ): Promise<Result<ContextResumePacket, AppError>> {
    const project = await this.deps.uow.read((tx) => this.requireProject(tx, slug));
    if (!project.ok) return project;
    const projectId = project.value.id;
    const { sources } = this.ports;
    const [worktrees, openPrs, ticketStatus, pendingReview, nextStep] = await Promise.all([
      settle(() => sources.worktrees(ctx, projectId)),
      settle(() => sources.openPrs(ctx, projectId)),
      settle(() => sources.ticketStatus(ctx, projectId)),
      settle(() => sources.pendingReview(ctx, projectId)),
      settle(() => sources.nextStep(ctx, projectId)),
    ]);
    const built = buildContextResumePacket({
      projectId,
      breadcrumbNote: breadcrumb ?? null,
      worktreeState: sectionOf(worktrees),
      openPrs: sectionOf(openPrs),
      pendingTicketOps: sectionOf(ticketStatus),
      pendingProposals: sectionOf(
        pendingReview.ok ? ok(pendingReview.value.proposals) : pendingReview,
      ),
      pendingContests: sectionOf(
        pendingReview.ok ? ok(pendingReview.value.contests) : pendingReview,
      ),
      nextStep: sectionOf(nextStep),
      parkedAt: toIso(this.deps.clock.now()),
    });
    if (!built.ok) return built;
    const packet = built.value;
    const packetId = this.deps.ids.next();
    return runResult(this.deps.uow, async (tx) => {
      const saved = await this.ports.packets.upsert(tx, packet);
      if (!saved.ok) return saved;
      await this.deps.events.append(tx, [
        createEvent(
          {
            type: 'project.handoff_saved',
            aggregate: 'project',
            aggregateId: projectId,
            payload: { workspaceId: ctx.workspaceId, projectId, packetId },
            actor: ctx.actor,
          },
          this.deps.clock,
        ),
      ]);
      return ok(packet);
    });
  }

  resume(ctx: UseCaseContext, slug: string): Promise<Result<ResumeView, AppError>> {
    return this.reader.resume(ctx, slug);
  }

  async focus(
    _ctx: UseCaseContext,
    slug: string,
    on: boolean,
  ): Promise<Result<ParaProject, AppError>> {
    return runResult(this.deps.uow, async (tx) => {
      const found = await this.requireProject(tx, slug);
      if (!found.ok) return found;
      if (on && found.value.archivedAt !== null) {
        return err(appError('precondition_failed', 'an archived project cannot take focus'));
      }
      if (on) {
        const active = await this.ports.projects.listActive(tx);
        if (!active.ok) return active;
        for (const other of active.value) {
          if (other.id !== found.value.id && other.focus) {
            const cleared = await this.ports.projects.update(tx, { ...other, focus: false });
            if (!cleared.ok) return cleared;
          }
        }
      }
      const next: ParaProject = { ...found.value, focus: on };
      const updated = await this.ports.projects.update(tx, next);
      if (!updated.ok) return updated;
      return ok(next);
    });
  }

  async wipStatus(ctx: UseCaseContext): Promise<Result<WipStatus, AppError>> {
    const count = await this.ports.runs.countActiveFeatureRuns(ctx);
    if (!count.ok) return count;
    return ok({ activeFeatureRuns: count.value, warning: wipWarning(count.value) });
  }

  async notify(
    ctx: UseCaseContext,
    notice: ProjectNotice,
  ): Promise<Result<NoticeOutcome, AppError>> {
    let focusProjectId: string | null = null;
    if (this.deps.toggles.isOn('attention.focusShield')) {
      const active = await this.deps.uow.read((tx) => this.ports.projects.listActive(tx));
      if (!active.ok) return active;
      focusProjectId = active.value.find((project) => project.focus)?.id ?? null;
    }
    const decision = evaluateIntervention(notice, { focusProjectId });
    if (decision.deliver === 'queue' && decision.reason === 'intervention_policy') {
      return ok({ delivered: false, reason: 'intervention_policy' });
    }
    const deferred = decision.deliver === 'queue';
    const submitted = await this.ports.attention.submit(ctx, { ...notice, deferred });
    if (!submitted.ok) return submitted;
    return ok(deferred ? { delivered: false, reason: 'focus_mode' } : { delivered: true });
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
