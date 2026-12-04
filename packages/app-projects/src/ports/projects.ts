// SPDX-License-Identifier: Apache-2.0
// Consumer-owned ports for project lifecycle, handoff packets and attention delivery.

import type { Tx, UseCaseContext } from '@ambrosio/app-kit';
import type { Result } from '@ambrosio/kernel';
import type {
  ContextResumePacket,
  NextStepSpec,
  OpenPrState,
  ParaProject,
  PendingReviewCounts,
  ProjectNotice,
  TicketStatusSnapshot,
  WorktreeState,
} from '@ambrosio/domain-projects';

export type ProjectSettings = {
  readonly stages: readonly string[];
  readonly integrations: Readonly<Record<string, boolean>>;
  readonly featureTag: string | null;
};

export interface ProjectRepository {
  insert(tx: Tx, project: ParaProject, settings: ProjectSettings): Promise<Result<void>>;
  getBySlug(tx: Tx, slug: string): Promise<Result<ParaProject | null>>;
  update(tx: Tx, project: ParaProject): Promise<Result<void>>;
  getSettings(tx: Tx, projectId: string): Promise<Result<ProjectSettings>>;
  saveSettings(tx: Tx, projectId: string, settings: ProjectSettings): Promise<Result<void>>;
  /** Idempotent: attaching the same repository twice leaves one link. */
  attachRepo(tx: Tx, projectId: string, repoSlug: string): Promise<Result<void>>;
  /** Projects that are not archived. */
  listActive(tx: Tx): Promise<Result<readonly ParaProject[]>>;
}

export interface RepoRegistry {
  exists(tx: Tx, repoSlug: string): Promise<Result<boolean>>;
}

export interface HandoffPacketRepository {
  /** One packet per project; a newer packet replaces the older one. */
  upsert(tx: Tx, packet: ContextResumePacket): Promise<Result<void>>;
  get(tx: Tx, projectId: string): Promise<Result<ContextResumePacket | null>>;
}

export interface HandoffStateSources {
  worktrees(ctx: UseCaseContext, projectId: string): Promise<Result<readonly WorktreeState[]>>;
  openPrs(ctx: UseCaseContext, projectId: string): Promise<Result<readonly OpenPrState[]>>;
  ticketStatus(ctx: UseCaseContext, projectId: string): Promise<Result<TicketStatusSnapshot>>;
  pendingReview(ctx: UseCaseContext, projectId: string): Promise<Result<PendingReviewCounts>>;
  nextStep(ctx: UseCaseContext, projectId: string): Promise<Result<NextStepSpec | null>>;
}

export interface ActiveRunCounter {
  countActiveFeatureRuns(ctx: UseCaseContext): Promise<Result<number>>;
}

export type ProjectAttentionNotice = ProjectNotice & { readonly deferred: boolean };

export interface AttentionSink {
  submit(ctx: UseCaseContext, notice: ProjectAttentionNotice): Promise<Result<void>>;
}
