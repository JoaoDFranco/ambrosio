// SPDX-License-Identifier: Apache-2.0
// In-memory fakes for the project lifecycle ports.

import type { Tx, UseCaseContext } from '@ambrosio/app-kit';
import { appError, err, ok, type Result } from '@ambrosio/kernel';
import type {
  ContextResumePacket,
  NextStepSpec,
  OpenPrState,
  ParaProject,
  PendingReviewCounts,
  TicketStatusSnapshot,
  WorktreeState,
} from '@ambrosio/domain-projects';

import type {
  ActiveRunCounter,
  AttentionSink,
  HandoffPacketRepository,
  HandoffStateSources,
  ProjectAttentionNotice,
  ProjectRepository,
  ProjectSettings,
  RepoRegistry,
} from '../ports/projects';

export class InMemoryProjectRepository implements ProjectRepository {
  readonly projects = new Map<string, ParaProject>();
  readonly settings = new Map<string, ProjectSettings>();
  readonly repoLinks = new Map<string, Set<string>>();

  insert(_tx: Tx, project: ParaProject, settings: ProjectSettings): Promise<Result<void>> {
    this.projects.set(project.id, project);
    this.settings.set(project.id, settings);
    return Promise.resolve(ok(undefined));
  }

  getBySlug(_tx: Tx, slug: string): Promise<Result<ParaProject | null>> {
    const found = [...this.projects.values()].find((project) => project.slug === slug);
    return Promise.resolve(ok(found ?? null));
  }

  update(_tx: Tx, project: ParaProject): Promise<Result<void>> {
    this.projects.set(project.id, project);
    return Promise.resolve(ok(undefined));
  }

  getSettings(_tx: Tx, projectId: string): Promise<Result<ProjectSettings>> {
    const found = this.settings.get(projectId);
    return Promise.resolve(
      found === undefined ? err(appError('not_found', 'project settings not found')) : ok(found),
    );
  }

  saveSettings(_tx: Tx, projectId: string, settings: ProjectSettings): Promise<Result<void>> {
    this.settings.set(projectId, settings);
    return Promise.resolve(ok(undefined));
  }

  attachRepo(_tx: Tx, projectId: string, repoSlug: string): Promise<Result<void>> {
    const links = this.repoLinks.get(projectId) ?? new Set<string>();
    links.add(repoSlug);
    this.repoLinks.set(projectId, links);
    return Promise.resolve(ok(undefined));
  }

  listActive(): Promise<Result<readonly ParaProject[]>> {
    return Promise.resolve(
      ok([...this.projects.values()].filter((project) => project.archivedAt === null)),
    );
  }
}

export class InMemoryRepoRegistry implements RepoRegistry {
  private readonly slugs: Set<string>;

  constructor(slugs: readonly string[] = []) {
    this.slugs = new Set(slugs);
  }

  exists(_tx: Tx, repoSlug: string): Promise<Result<boolean>> {
    return Promise.resolve(ok(this.slugs.has(repoSlug)));
  }
}

export class InMemoryHandoffPacketRepository implements HandoffPacketRepository {
  readonly packets = new Map<string, ContextResumePacket>();

  upsert(_tx: Tx, packet: ContextResumePacket): Promise<Result<void>> {
    this.packets.set(packet.projectId, packet);
    return Promise.resolve(ok(undefined));
  }

  get(_tx: Tx, projectId: string): Promise<Result<ContextResumePacket | null>> {
    return Promise.resolve(ok(this.packets.get(projectId) ?? null));
  }
}

export type HandoffSourceName =
  'worktrees' | 'openPrs' | 'ticketStatus' | 'pendingReview' | 'nextStep';

/** Scripted state sources that count every call and can fail by name. */
export class ScriptedHandoffSources implements HandoffStateSources {
  calls = 0;
  failing = new Set<HandoffSourceName>();
  worktreeValue: readonly WorktreeState[] = [];
  openPrValue: readonly OpenPrState[] = [];
  ticketValue: TicketStatusSnapshot = { pendingOps: 0, unknownOps: 0, lastSyncAt: null };
  reviewValue: PendingReviewCounts = { proposals: 0, contests: 0 };
  nextStepValue: NextStepSpec | null = null;

  private respond<T>(name: HandoffSourceName, value: T): Promise<Result<T>> {
    this.calls += 1;
    return Promise.resolve(
      this.failing.has(name) ? err(appError('unavailable', `${name} source is down`)) : ok(value),
    );
  }

  worktrees(): Promise<Result<readonly WorktreeState[]>> {
    return this.respond('worktrees', this.worktreeValue);
  }

  openPrs(): Promise<Result<readonly OpenPrState[]>> {
    return this.respond('openPrs', this.openPrValue);
  }

  ticketStatus(): Promise<Result<TicketStatusSnapshot>> {
    return this.respond('ticketStatus', this.ticketValue);
  }

  pendingReview(): Promise<Result<PendingReviewCounts>> {
    return this.respond('pendingReview', this.reviewValue);
  }

  nextStep(): Promise<Result<NextStepSpec | null>> {
    return this.respond('nextStep', this.nextStepValue);
  }
}

export class StaticRunCounter implements ActiveRunCounter {
  count: number;

  constructor(count = 0) {
    this.count = count;
  }

  countActiveFeatureRuns(): Promise<Result<number>> {
    return Promise.resolve(ok(this.count));
  }
}

export class RecordingAttentionSink implements AttentionSink {
  readonly submitted: ProjectAttentionNotice[] = [];

  submit(_ctx: UseCaseContext, notice: ProjectAttentionNotice): Promise<Result<void>> {
    this.submitted.push(notice);
    return Promise.resolve(ok(undefined));
  }
}
