// SPDX-License-Identifier: Apache-2.0
// Persistence and lookup ports for work items, snapshots and queue admission.

import type { Tx } from '@ambrosio/app-kit';
import type { Result, AppError } from '@ambrosio/kernel';
import type { WorkItem, WorkItemReadiness, WorkItemState } from '@ambrosio/domain-work';
import type { Classification } from '@ambrosio/schemas';

import type { TicketReader } from './ticket-reader';

export type WorkItemListFilter = {
  readonly status?: WorkItemState;
};

export interface WorkItemRepository {
  list(
    tx: Tx,
    workspaceId: string,
    filter: WorkItemListFilter,
  ): Promise<Result<readonly WorkItem[], AppError>>;
  get(tx: Tx, workspaceId: string, id: string): Promise<Result<WorkItem | null, AppError>>;
  findByExternalKey(tx: Tx, workspaceId: string, externalKey: string): Promise<WorkItem | null>;
  save(tx: Tx, item: WorkItem): Promise<void>;
  listQueueCandidates(tx: Tx, workspaceId: string): Promise<Result<readonly WorkItem[], AppError>>;
  countRunningImplementationRuns(tx: Tx, workspaceId: string): Promise<number>;
  countRunningRunsOnRepo(tx: Tx, workspaceId: string, repo: string | null): Promise<number>;
}

export type StoredTicketSourceSnapshot = {
  readonly id: string;
  readonly workItemId: string;
  readonly provider: string;
  readonly issueKey: string;
  readonly fetchedAt: Date;
  readonly payloadHash: string;
  readonly providerFields: unknown;
  readonly comments: unknown;
  readonly changelog: unknown;
  readonly links: unknown;
  readonly externalLinks: unknown;
  readonly attachmentsMeta: unknown;
  readonly classification: Classification;
  /** Provider field ids dropped as restricted; values are not stored. */
  readonly skippedFields: readonly string[];
};

export interface TicketSourceSnapshotRepository {
  insert(tx: Tx, snapshot: StoredTicketSourceSnapshot): Promise<void>;
  countForWorkItem(tx: Tx, workItemId: string): Promise<number>;
}

export interface TicketLinkLookup {
  hasTicketLink(tx: Tx, workspaceId: string, issueKey: string): Promise<boolean>;
}

export interface ReadinessCheck {
  evaluate(
    tx: Tx,
    input: { readonly issueKey: string; readonly providerFields: unknown },
  ): Promise<Result<WorkItemReadiness, AppError>>;
}

export interface SnapshotClassifier {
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
  >;
}

export interface PrLookup {
  countAgentPrsAwaitingReview(tx: Tx, workspaceId: string): Promise<number>;
}

export type WorkItemPorts = {
  readonly workItems: WorkItemRepository;
  readonly ticketSnapshots: TicketSourceSnapshotRepository;
  readonly ticketLinks: TicketLinkLookup;
  readonly readiness: ReadinessCheck;
  readonly classifier: SnapshotClassifier;
  readonly prLookup: PrLookup;
  readonly tickets: TicketReader;
};
