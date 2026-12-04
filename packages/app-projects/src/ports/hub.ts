// SPDX-License-Identifier: Apache-2.0
// Consumer-owned ports for the feature hub: artifact sources, changelog, summary and affinity.

import type { Tx, UseCaseContext } from '@ambrosio/app-kit';
import type { Result } from '@ambrosio/kernel';
import type {
  AffinityRow,
  ChangelogEntry,
  FeatureHubSnapshot,
  HubBookMount,
  HubPr,
  HubSpec,
  HubTicket,
  RollingSummary,
} from '@ambrosio/domain-projects';

export type HubPackage = { readonly key: string; readonly tags: readonly string[] };

export interface HubArtifactSources {
  ticketIssues(ctx: UseCaseContext, projectId: string): Promise<Result<readonly HubTicket[]>>;
  specRevisions(ctx: UseCaseContext, projectId: string): Promise<Result<readonly HubSpec[]>>;
  pullRequests(ctx: UseCaseContext, projectId: string): Promise<Result<readonly HubPr[]>>;
  mountedBooks(ctx: UseCaseContext, projectId: string): Promise<Result<readonly HubBookMount[]>>;
  featurePackages(ctx: UseCaseContext): Promise<Result<readonly HubPackage[]>>;
}

/** Append-only: the port has no update or delete method. */
export interface ProjectChangelogRepository {
  append(tx: Tx, projectId: string, entry: ChangelogEntry): Promise<Result<void>>;
  listSince(tx: Tx, projectId: string, since: string): Promise<Result<readonly ChangelogEntry[]>>;
}

export interface HubSummaryStore {
  get(tx: Tx, projectId: string): Promise<Result<RollingSummary | null>>;
  put(tx: Tx, projectId: string, summary: RollingSummary): Promise<Result<void>>;
}

export interface RollingSummaryDrafter {
  draft(ctx: UseCaseContext, snapshot: FeatureHubSnapshot): Promise<Result<string>>;
}

/** Outcome of one finished run for a package, keyed by repository and package only. */
export type AffinityOutcomeInput = {
  readonly repoSlug: string;
  readonly packageKey: string;
  readonly cleanMerge: boolean;
  readonly verdictAccepted: boolean;
};

export interface RepoAgentAffinityRepository {
  recordOutcome(tx: Tx, outcome: AffinityOutcomeInput): Promise<Result<void>>;
  topForRepo(tx: Tx, repoSlug: string): Promise<Result<readonly AffinityRow[]>>;
}
