// SPDX-License-Identifier: Apache-2.0
// Consumer-owned ports for orchestration plans, agent requests, roster discovery and PR graphs.

import type { ApprovalGate, Tx, UseCaseContext } from '@ambrosio/app-kit';
import type { Iso8601, Result } from '@ambrosio/kernel';
import type { AgentRequestInput, InstalledAgentInput, Plan } from '@ambrosio/domain-work';
import type { PackageCategory, PlanPrEdge, PlanStep } from '@ambrosio/schemas';

import type { AgentTurns, IntakeRepository } from './intake';
import type { WorkItemRepository } from './work-items';

export type StoredPlan = Plan & {
  readonly workspaceId: string;
  readonly workItemId: string;
  readonly intakeRunId: string;
  readonly planHash: string;
  readonly approvedByToken: string | null;
  readonly rejectionReason: string | null;
  /** Set once a run has started from the approved plan; started plans are never staled. */
  readonly startedAt: Iso8601 | null;
  readonly createdAt: Iso8601;
  readonly updatedAt: Iso8601;
  readonly version: number;
};

export type AgentRequestRow = AgentRequestInput & {
  readonly id: string;
  readonly workspaceId: string;
  readonly workItemId: string;
  readonly projectId: string;
  readonly requestedBy: string;
  readonly createdAt: Iso8601;
  readonly waivedByPlanId: string | null;
  readonly waiverReason: string | null;
};

export type RosterCard = {
  readonly agentKey: string;
  readonly category: PackageCategory;
  readonly summary: string;
};

/** Default plan shape for a kind of work, used as context and as the plan when the orchestrator is off. */
export type WorkflowTemplate = {
  readonly key: string;
  readonly profile: string;
  readonly steps: readonly PlanStep[];
  readonly mandatoryGates: readonly string[];
  readonly expectedPrs: Plan['expectedPrs'];
  readonly prEdges: readonly PlanPrEdge[];
  readonly estimateMinutes: number;
  readonly cursorUsage: Plan['estimate']['cursorUsage'];
  readonly budgetLimitMinutes: number;
  readonly maxConcurrent: number;
};

export type PrGraphSnapshot = {
  readonly edges: readonly PlanPrEdge[];
};

export interface PlanRepository {
  insert(tx: Tx, plan: StoredPlan): Promise<Result<void>>;
  get(tx: Tx, id: string): Promise<Result<StoredPlan | null>>;
  latestForWorkItem(tx: Tx, workItemId: string): Promise<Result<StoredPlan | null>>;
  listForWorkItem(tx: Tx, workItemId: string): Promise<Result<readonly StoredPlan[]>>;
  listOpenForIntake(tx: Tx, intakeRunId: string): Promise<Result<readonly StoredPlan[]>>;
  update(tx: Tx, plan: StoredPlan, expectedVersion: number): Promise<Result<void>>;
}

export interface AgentRequestRepository {
  insert(tx: Tx, row: AgentRequestRow): Promise<Result<void>>;
  forWorkItem(
    tx: Tx,
    workItemId: string,
    projectId: string,
  ): Promise<Result<readonly AgentRequestRow[]>>;
  recordWaiver(tx: Tx, id: string, planId: string, reason: string): Promise<Result<void>>;
}

export interface DiscoveryLookup {
  rosterCards(
    ctx: UseCaseContext,
    input: {
      readonly projectId: string;
      readonly maxCards: number;
      readonly cardTokens: number;
      readonly categories: readonly PackageCategory[];
    },
  ): Promise<Result<readonly RosterCard[]>>;
  installedAgents(
    ctx: UseCaseContext,
    projectId: string,
  ): Promise<Result<readonly InstalledAgentInput[]>>;
}

export interface BlueprintLookup {
  template(
    ctx: UseCaseContext,
    input: { readonly flavour?: string; readonly workKind?: string },
  ): Promise<Result<WorkflowTemplate>>;
}

export interface PolicyLookup {
  bundleHash(ctx: UseCaseContext, projectId: string): Promise<Result<string>>;
}

export interface PrGraphLookup {
  graph(ctx: UseCaseContext, workItemId: string): Promise<Result<PrGraphSnapshot>>;
}

export type OrchestratorPorts = {
  readonly plans: PlanRepository;
  readonly requests: AgentRequestRepository;
  readonly discovery: DiscoveryLookup;
  readonly blueprints: BlueprintLookup;
  readonly policy: PolicyLookup;
  readonly prGraph: PrGraphLookup;
  readonly intake: IntakeRepository;
  readonly turns: AgentTurns;
  readonly workItems: WorkItemRepository;
  readonly approvals: ApprovalGate;
};
