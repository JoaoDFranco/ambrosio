// SPDX-License-Identifier: Apache-2.0
// Work item create, list, queue, lifecycle transitions and import orchestration.

import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import { appError, type AppError, type Result, err, ok } from '@ambrosio/kernel';
import {
  canStartImplementationRun,
  canStartIntake,
  createWorkItem,
  orderQueue,
  transitionWorkItem,
  type AdmissionResult,
  type QueueLimits,
  type WorkItem,
  type WorkItemState,
  type WorkItemTransition,
} from '@ambrosio/domain-work';

import { WorkItemImporter, type ImportOutcome, type ImportRequest } from './import';
import type { WorkItemListFilter, WorkItemPorts } from './ports/work-items';

export type { ImportOutcome, ImportRequest };
export { MAX_IMPORT_ISSUES } from './import';
export type { WorkItemPorts } from './ports/work-items';

export type CreateWorkItemServiceInput = {
  readonly title: string;
  readonly profileKey: string;
  readonly repo?: string | null;
  readonly priority?: string | null;
};

export type QueueEntry = {
  readonly item: WorkItem;
  readonly canStartImplementation: AdmissionResult;
  readonly canStartIntake: AdmissionResult;
};

function mapTransitionError(error: AppError): AppError {
  if (error.code === 'precondition_failed') {
    return appError('conflict', error.message);
  }
  return error;
}

function queueLimitsFromSettings(settings: AppDeps['settings']): QueueLimits {
  return {
    maxConcurrent: settings.get('runs.maxConcurrent'),
    maxConcurrentPerRepo: settings.get('runs.maxConcurrentPerRepo'),
    reviewCapacityLimit: settings.get('runs.reviewCapacityLimit'),
  };
}

export class WorkItemService {
  private readonly clock: AppDeps['clock'];
  private readonly ids: AppDeps['ids'];
  private readonly uow: AppDeps['uow'];
  private readonly events: AppDeps['events'];
  private readonly settings: AppDeps['settings'];
  private readonly ports: WorkItemPorts;
  private readonly importer: WorkItemImporter;

  constructor(deps: AppDeps, ports: WorkItemPorts) {
    this.clock = deps.clock;
    this.ids = deps.ids;
    this.uow = deps.uow;
    this.events = deps.events;
    this.settings = deps.settings;
    this.ports = ports;
    this.importer = new WorkItemImporter(deps, ports);
  }

  async create(
    ctx: UseCaseContext,
    input: CreateWorkItemServiceInput,
  ): Promise<Result<WorkItem, AppError>> {
    return this.uow.run(async (tx) => {
      const existingItems = await this.ports.workItems.list(tx, ctx.workspaceId, {});
      if (!existingItems.ok) {
        return existingItems;
      }
      const created = createWorkItem(
        {
          kind: 'local',
          id: this.ids.next(),
          workspaceId: ctx.workspaceId,
          title: input.title,
          profileKey: input.profileKey,
          repo: input.repo,
          priority: input.priority,
        },
        { existingItems: existingItems.value },
        this.clock,
        ctx.actor,
      );
      if (!created.ok) {
        return created;
      }
      if (created.value.event === null) {
        return err(appError('conflict', 'duplicate local work item'));
      }
      await this.ports.workItems.save(tx, created.value.item);
      await this.events.append(tx, [created.value.event]);
      return ok(created.value.item);
    });
  }

  async list(
    ctx: UseCaseContext,
    filter: WorkItemListFilter,
  ): Promise<Result<readonly WorkItem[], AppError>> {
    return this.uow.read((tx) => this.ports.workItems.list(tx, ctx.workspaceId, filter));
  }

  async get(ctx: UseCaseContext, id: string): Promise<Result<WorkItem, AppError>> {
    return this.uow.read(async (tx) => {
      const row = await this.ports.workItems.get(tx, ctx.workspaceId, id);
      if (!row.ok) {
        return row;
      }
      if (row.value === null) {
        return err(appError('not_found', 'work item not found'));
      }
      return ok(row.value);
    });
  }

  async import(
    ctx: UseCaseContext,
    request: ImportRequest,
  ): Promise<Result<ImportOutcome, AppError>> {
    return this.importer.import(ctx, request);
  }

  async queue(ctx: UseCaseContext): Promise<Result<readonly QueueEntry[], AppError>> {
    return this.uow.read(async (tx) => {
      const candidates = await this.ports.workItems.listQueueCandidates(tx, ctx.workspaceId);
      if (!candidates.ok) {
        return candidates;
      }
      const limits = queueLimitsFromSettings(this.settings);
      const awaitingMyReviewCount = await this.ports.prLookup.countAgentPrsAwaitingReview(
        tx,
        ctx.workspaceId,
      );
      const runningImplementationRuns = await this.ports.workItems.countRunningImplementationRuns(
        tx,
        ctx.workspaceId,
      );

      const ordered = orderQueue(candidates.value);
      const entries: QueueEntry[] = [];
      for (const item of ordered) {
        const runningRunsOnRepo = await this.ports.workItems.countRunningRunsOnRepo(
          tx,
          ctx.workspaceId,
          item.repo,
        );
        const snapshot = {
          awaitingMyReviewCount,
          runningImplementationRuns,
          runningRunsOnRepo,
          limits,
        };
        const implementation = canStartImplementationRun(snapshot);
        if (!implementation.ok) {
          return implementation;
        }
        const intake = canStartIntake(snapshot);
        if (!intake.ok) {
          return intake;
        }
        entries.push({
          item,
          canStartImplementation: implementation.value,
          canStartIntake: intake.value,
        });
      }
      return ok(entries);
    });
  }

  async transition(
    ctx: UseCaseContext,
    id: string,
    to: WorkItemTransition,
  ): Promise<Result<WorkItem, AppError>> {
    return this.uow.run(async (tx) => {
      const row = await this.ports.workItems.get(tx, ctx.workspaceId, id);
      if (!row.ok) {
        return row;
      }
      if (row.value === null) {
        return err(appError('not_found', 'work item not found'));
      }
      const changed = transitionWorkItem(row.value, to, this.clock, ctx.actor);
      if (!changed.ok) {
        return err(mapTransitionError(changed.error));
      }
      await this.ports.workItems.save(tx, changed.value.item);
      if (changed.value.event !== null) {
        await this.events.append(tx, [changed.value.event]);
      }
      return ok(changed.value.item);
    });
  }
}

export type { WorkItem, WorkItemState, WorkItemTransition };
