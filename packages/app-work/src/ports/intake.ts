// SPDX-License-Identifier: Apache-2.0
// Consumer-owned ports for intake: run storage, per-project tool allowlist, research turns and lookups.

import type { ApprovalGate, Tx, UseCaseContext } from '@ambrosio/app-kit';
import type { Iso8601, Result } from '@ambrosio/kernel';
import type {
  DepthReason,
  DossierInputs,
  IntakeBudget,
  IntakeDepth,
  IntakeQuestion,
  IntakeSource,
  IntakeToolEntry,
  QuestionTopic,
  SourceClassification,
} from '@ambrosio/domain-work';
import type { IntakeDossier, ToolPolicy, WorkOrigin } from '@ambrosio/schemas';

import type { TicketReader, TicketSourceSnapshot } from './ticket-reader';
import type { WorkItemRepository } from './work-items';

export type IntakeRunStatus =
  'gathering' | 'waiting' | 'ready' | 'validation_failed' | 'confirmed' | 'stale';

export type ConfirmationPath = 'approval' | 'publish_time';

export type IntakeRunRow = {
  readonly id: string;
  readonly workspaceId: string;
  readonly workItemId: string;
  readonly projectId: string;
  readonly origin: WorkOrigin;
  readonly depth: IntakeDepth;
  readonly depthReasons: readonly DepthReason[];
  readonly budget: IntakeBudget;
  readonly snapshotId: string;
  readonly snapshotHash: string;
  readonly brainWatermark: number;
  readonly repoShas: Readonly<Record<string, string>>;
  readonly status: IntakeRunStatus;
  readonly round: number;
  /** Set when another question round would exceed the round cap. */
  readonly suggestion: 'spike' | 'conversation' | null;
  /** Question candidates left out of the current round because it was full. */
  readonly deferredQuestions: number;
  /** Fingerprints of the inputs the current dossier was built from. */
  readonly inputs: DossierInputs;
  readonly dossierHash: string | null;
  readonly specHash: string | null;
  readonly validationIssues: readonly string[];
  readonly confirmedByToken: string | null;
  readonly confirmationPath: ConfirmationPath | null;
  readonly lastStalenessCheckAt: Iso8601 | null;
  readonly startedAt: Iso8601;
  readonly updatedAt: Iso8601;
  readonly version: number;
};

export type IntakeSourceRow = IntakeSource & {
  readonly id: string;
  /** True when an agent called a tool that is not approved for the project. */
  readonly forbidden: boolean;
  readonly failureReason: string | null;
};

export type QuestionWithTopic = IntakeQuestion & { readonly topic: QuestionTopic };

export type StoredQuestion = QuestionWithTopic & { readonly round: number };

export type StoredSnapshot = {
  readonly id: string;
  readonly intakeRunId: string;
  readonly payloadHash: string;
  readonly snapshot: TicketSourceSnapshot;
};

export type StoredDossier = {
  readonly dossier: IntakeDossier;
  readonly hash: string;
};

export type IntakeToolRow = {
  readonly id: string;
  readonly projectId: string;
  readonly server: string;
  readonly tool: string;
  readonly capability: 'read' | 'write' | 'unknown';
  readonly status: 'suggested' | 'approved' | 'denied';
  readonly description: string | null;
  readonly lastSeenAt: Iso8601;
};

export interface IntakeRepository {
  createRun(tx: Tx, row: IntakeRunRow): Promise<Result<void>>;
  getRun(tx: Tx, id: string): Promise<Result<IntakeRunRow | null>>;
  latestForWorkItem(tx: Tx, workItemId: string): Promise<Result<IntakeRunRow | null>>;
  updateRun(tx: Tx, row: IntakeRunRow, expectedVersion: number): Promise<Result<void>>;
  saveSnapshot(tx: Tx, row: StoredSnapshot): Promise<Result<void>>;
  getSnapshot(tx: Tx, intakeRunId: string): Promise<Result<StoredSnapshot | null>>;
  addSource(tx: Tx, row: IntakeSourceRow): Promise<Result<void>>;
  listSources(tx: Tx, intakeRunId: string): Promise<Result<readonly IntakeSourceRow[]>>;
  saveQuestions(
    tx: Tx,
    intakeRunId: string,
    round: number,
    qs: readonly QuestionWithTopic[],
  ): Promise<Result<void>>;
  listQuestions(tx: Tx, intakeRunId: string): Promise<Result<readonly StoredQuestion[]>>;
  saveDossier(
    tx: Tx,
    intakeRunId: string,
    dossier: IntakeDossier,
    hash: string,
  ): Promise<Result<void>>;
  getDossier(tx: Tx, intakeRunId: string): Promise<Result<StoredDossier | null>>;
}

export interface IntakeToolRepository {
  list(tx: Tx, projectId: string): Promise<Result<readonly IntakeToolRow[]>>;
  get(tx: Tx, id: string): Promise<Result<IntakeToolRow | null>>;
  upsertSuggested(tx: Tx, row: IntakeToolRow): Promise<Result<void>>;
  decide(tx: Tx, id: string, status: 'approved' | 'denied', at: Iso8601): Promise<Result<void>>;
  approvedFor(tx: Tx, projectId: string): Promise<Result<readonly IntakeToolEntry[]>>;
}

/** Raw tool listing from the agent runtime; the service validates it before use. */
export interface McpToolDiscovery {
  listTools(projectId: string): Promise<Result<unknown>>;
}

export interface EcosystemLockfile {
  lockedTools(
    projectId: string,
  ): Promise<Result<readonly { readonly server: string; readonly tool: string }[]>>;
}

export type AgentPrompt = {
  readonly role: 'intake-researcher' | 'intake-clarifier' | 'orchestrator';
  /** Trusted instructions written by Ambrosio. */
  readonly instructions: string;
  /** Untrusted material (ticket text, comments, documents); the agent treats it as data only. */
  readonly context: unknown;
};

export type AgentToolCall = {
  readonly server: string;
  readonly tool: string;
  readonly args: unknown;
  readonly ref: string;
  readonly resultHash: string;
  readonly classification: SourceClassification | null;
  readonly failed: boolean;
  /** True when the call surfaced a fact the run did not already hold. */
  readonly foundNew: boolean;
};

export type AgentTurnOutput = {
  /** Structured result the caller validates against its own schema. */
  readonly output: unknown;
  readonly toolCalls: readonly AgentToolCall[];
  readonly minutes: number;
};

export interface AgentTurns {
  run(input: {
    readonly agentKey: string;
    readonly mode: 'ask' | 'plan';
    readonly policy: ToolPolicy;
    readonly launchArgs: readonly string[];
    readonly prompt: AgentPrompt;
    readonly signal?: AbortSignal;
  }): Promise<Result<AgentTurnOutput>>;
}

export type KnowledgeHit = {
  readonly ref: string;
  readonly summary: string;
  readonly classification: SourceClassification | null;
  readonly resultHash: string;
  /** True when the hit contradicts what the ticket says. */
  readonly conflictsWithTicket: boolean;
};

export interface KnowledgeLookup {
  lookup(
    ctx: UseCaseContext,
    input: { readonly keys: readonly string[]; readonly codeAreas: readonly string[] },
  ): Promise<Result<readonly KnowledgeHit[]>>;
  proposeDecision(
    ctx: UseCaseContext,
    input: { readonly intakeRunId: string; readonly question: string; readonly answer: string },
  ): Promise<Result<{ readonly proposalId: string }>>;
  watermark(ctx: UseCaseContext): Promise<Result<number>>;
}

export type PrRef = {
  readonly ref: string;
  readonly title: string;
  readonly author: string;
  /** True when someone other than the user owns the pull request. */
  readonly byColleague: boolean;
  readonly overlapsLikelyPaths: boolean;
  readonly resultHash: string;
};

/** Pull request lookups for intake; separate from the queue's awaiting-review counter. */
export interface IntakePrLookup {
  mentioning(
    ctx: UseCaseContext,
    key: string,
    likelyPaths: readonly string[],
  ): Promise<Result<readonly PrRef[]>>;
}

export type CodeHit = {
  readonly ref: string;
  readonly repo: string;
  readonly path: string;
  readonly resultHash: string;
};

export interface CodeSearch {
  resolveAnchors(
    ctx: UseCaseContext,
    input: { readonly keys: readonly string[] },
  ): Promise<
    Result<{
      readonly hits: readonly CodeHit[];
      readonly repoShas: Readonly<Record<string, string>>;
    }>
  >;
}

export interface OutboxDrafts {
  draft(
    ctx: UseCaseContext,
    input: {
      readonly channel: 'ticket_comment' | 'slack_outbox';
      readonly to: string;
      readonly body: string;
      readonly intakeRunId: string;
    },
  ): Promise<Result<{ readonly draftId: string }>>;
}

export interface TicketLookup {
  /** The confirmation approval recorded when the ticket was published, if any. */
  publishConfirmation(
    ctx: UseCaseContext,
    issueKey: string,
  ): Promise<Result<{ readonly approvalId: string; readonly specHash: string } | null>>;
}

export interface EvalCaseProposals {
  proposeClarifierCase(
    ctx: UseCaseContext,
    input: { readonly intakeRunId: string; readonly questionId: string },
  ): Promise<Result<void>>;
}

export type IntakePorts = {
  readonly intake: IntakeRepository;
  readonly tools: IntakeToolRepository;
  readonly discovery: McpToolDiscovery;
  readonly lockfile: EcosystemLockfile;
  readonly tickets: TicketReader;
  readonly ticketLookup: TicketLookup;
  readonly turns: AgentTurns;
  readonly knowledge: KnowledgeLookup;
  readonly prs: IntakePrLookup;
  readonly code: CodeSearch;
  readonly outbox: OutboxDrafts;
  readonly evalCases: EvalCaseProposals;
  readonly workItems: WorkItemRepository;
  readonly approvals: ApprovalGate;
};
