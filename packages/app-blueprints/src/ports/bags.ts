// SPDX-License-Identifier: Apache-2.0
// Outbound ports for agent discovery and knowledge bags. Every write port touches only bag
// references and their signals; nothing here can write agent packages or installs.

import type { ApprovalGate, Tx, UnitOfWork, UseCaseContext } from '@ambrosio/app-kit';
import type { AppError, Page, Result } from '@ambrosio/kernel';
import type { BagLayer, KnowledgeReference, ReferenceStatus } from '@ambrosio/schemas';

import type { AgentInstall } from '@ambrosio/domain-blueprints';
import type { Lane, ModelClass } from '@ambrosio/domain-blueprints';
import type {
  DiscoveryContext,
  SuggestInstallInput,
} from '@ambrosio/domain-blueprints';
import type { RosterCardTrackRecord } from '@ambrosio/domain-blueprints';

/** A stored knowledge reference. The row has no author, reviewer or person fields by design. */
export type StoredReferenceRow = {
  readonly id: string;
  readonly reference: KnowledgeReference;
  readonly revision: number;
  /** Pull request a merged-code reference was learned from; used for the per-PR candidate cap. */
  readonly mergedPrRef?: string;
  readonly createdAt: string;
};

export type ReferenceHistoryEntry = {
  readonly at: string;
  readonly status: ReferenceStatus;
  readonly revision: number;
  readonly note?: string;
};

export const REFERENCE_SIGNAL_KINDS = [
  'note',
  'verdict',
  'run_outcome',
  'merged_code',
  'sweep',
] as const;
export type ReferenceSignalRowKind = (typeof REFERENCE_SIGNAL_KINDS)[number];

/** Metadata change a signal produced; queued (not applied) unless metadata auto-apply is on. */
export type ReferenceSignalDelta = {
  readonly weight?: { readonly before: number; readonly after: number };
  readonly injected?: { readonly before: number; readonly after: number };
  readonly cited?: { readonly before: number; readonly after: number };
  readonly lastVerifiedSha?: { readonly before: string | null; readonly after: string };
  readonly status?: { readonly before: ReferenceStatus; readonly after: ReferenceStatus };
};

/** Evidence that moves a reference. It cites runs, PRs or commits, never people. */
export type ReferenceSignalRow = {
  readonly id: string;
  readonly referenceId: string;
  readonly kind: ReferenceSignalRowKind;
  readonly ref: string;
  readonly delta: ReferenceSignalDelta;
  readonly applied: boolean;
  readonly at: string;
};

export type ReferenceListQuery = {
  readonly agentKey: string;
  readonly layer?: BagLayer;
  readonly status?: ReferenceStatus;
  readonly cursor?: string;
  readonly limit: number;
};

/** Learning columns of a reference; the meta role writes these and nothing else on the row. */
export type ReferenceLearningCounters = {
  readonly weight: number;
  readonly injectedCount: number;
  readonly citedCount: number;
  readonly lastVerifiedSha: string | null;
  readonly outcomes: number;
  readonly explorationN: number;
};

export type RecordLearningInput = {
  readonly referenceId: string;
  readonly signal: ReferenceSignalRow;
  readonly counters: ReferenceLearningCounters;
  readonly history: ReferenceHistoryEntry | null;
};

export interface ReferenceRepository {
  list(tx: Tx, query: ReferenceListQuery): Promise<Result<Page<StoredReferenceRow>, AppError>>;
  listForAgents(
    tx: Tx,
    agentKeys: readonly string[],
  ): Promise<Result<readonly StoredReferenceRow[], AppError>>;
  get(tx: Tx, id: string): Promise<Result<StoredReferenceRow | null, AppError>>;
  insert(
    tx: Tx,
    row: StoredReferenceRow,
    history: ReferenceHistoryEntry,
  ): Promise<Result<void, AppError>>;
  /** `SELECT ... FOR UPDATE` on the review pool, so one decision at a time sees a stable revision. */
  lockForUpdate(tx: Tx, id: string): Promise<Result<StoredReferenceRow | null, AppError>>;
  /** Writes the decision columns (status, body, pointers, applies-when, revision) and its history entry. */
  decideUpdate(
    tx: Tx,
    row: StoredReferenceRow,
    history: ReferenceHistoryEntry | null,
  ): Promise<Result<void, AppError>>;
  /** Writes the signal row, the learning columns and the history entry together; bound to the meta role. */
  recordLearning(tx: Tx, input: RecordLearningInput): Promise<Result<void, AppError>>;
  history(tx: Tx, id: string): Promise<Result<readonly ReferenceHistoryEntry[], AppError>>;
  /** Team references I hid for myself, by key; hiding never changes the reference. */
  hiddenKeys(tx: Tx, agentKey: string): Promise<Result<readonly string[], AppError>>;
  countMergedCodeForPr(tx: Tx, prRef: string): Promise<Result<number, AppError>>;
}

export interface ReferenceSignalRepository {
  append(tx: Tx, row: ReferenceSignalRow): Promise<Result<void, AppError>>;
  listForReference(
    tx: Tx,
    referenceId: string,
  ): Promise<Result<readonly ReferenceSignalRow[], AppError>>;
}

export type InventoryAgent = {
  readonly install: AgentInstall;
  readonly lane: Lane;
  readonly modelClass: ModelClass;
};

/** Read-only view of installed agents. */
export interface AgentInventory {
  listInstalled(ctx: UseCaseContext): Promise<Result<readonly InventoryAgent[], AppError>>;
}

export type AgentDiscoveryStats = {
  readonly evalScore: number;
  /** How often I planned, kept and removed this agent; about the agent, never about people. */
  readonly trackRecord: RosterCardTrackRecord;
};

export interface DiscoveryStats {
  statsFor(ctx: UseCaseContext, agentKey: string): Promise<Result<AgentDiscoveryStats, AppError>>;
}

export type PolicyProposalTarget = 'policy_rule' | 'brainlift';

export type PolicyProposalInput = {
  readonly agentKey: string;
  readonly text: string;
  readonly target: PolicyProposalTarget;
  readonly riskClass: 'D';
};

/** Receives normative candidates so the writer and the reviewer keep sharing one policy bundle. */
export interface PolicyProposalSink {
  propose(
    ctx: UseCaseContext,
    input: PolicyProposalInput,
  ): Promise<Result<{ readonly proposalId: string }, AppError>>;
}

/** Catalogue agents that fit the dossier, whether installed or not. */
export interface CatalogueSuggestions {
  suggest(
    ctx: UseCaseContext,
    context: DiscoveryContext,
  ): Promise<Result<readonly SuggestInstallInput[], AppError>>;
}

/** What a reference has learned so far, as the learning update needs it. */
export type BagWeightRecord = {
  readonly referenceId: string;
  readonly layer: BagLayer;
  readonly status: ReferenceStatus;
  readonly revision: number;
  readonly counters: ReferenceLearningCounters;
  /** Consecutive low-weight outcomes of a public reference. */
  readonly lowStreak: number;
  /** A locked T1 reference never learns. */
  readonly lockedT1: boolean;
};

export type BagPredictionLog = {
  readonly log: readonly { readonly predicted: number; readonly outcome: 0 | 1 }[];
  readonly daysOfData: number;
  readonly currentHalfLife: number;
};

export interface BagOutcomeReader {
  /** True when a `run_outcome` signal for this pull request is already recorded for the reference. */
  alreadyRecorded(tx: Tx, referenceId: string, prId: string): Promise<Result<boolean, AppError>>;
}

export interface BagWeightReader {
  load(tx: Tx, referenceId: string): Promise<Result<BagWeightRecord | null, AppError>>;
  predictionLog(tx: Tx, layer: BagLayer): Promise<Result<BagPredictionLog, AppError>>;
}

export type BagProposalInput = {
  readonly kind: 'maintainer_flag' | 'half_life_recalibration';
  /** Reference id for a maintainer flag, the bag layer for a half-life proposal. */
  readonly key: string;
  readonly payload: Readonly<Record<string, unknown>>;
};

/** Creates review proposals on the app pool; one proposal per `(key, kind)`, so a retry never duplicates. */
export interface BagProposalSink {
  create(
    ctx: UseCaseContext,
    input: BagProposalInput,
  ): Promise<Result<{ readonly proposalId: string }, AppError>>;
}

/** Ports for BagLearningV2Service; every learning write runs in one transaction on the meta pool. */
export type BagLearningV2Ports = {
  readonly metaPool: UnitOfWork;
  readonly references: Pick<ReferenceRepository, 'recordLearning'>;
  readonly outcomes: BagOutcomeReader;
  readonly weights: BagWeightReader;
  readonly proposals: BagProposalSink;
};

/** Ports for DiscoveryService and BagService. */
export type BagPorts = {
  readonly references: ReferenceRepository;
  readonly signals: ReferenceSignalRepository;
  readonly agents: AgentInventory;
  readonly stats: DiscoveryStats;
  readonly policyProposals: PolicyProposalSink;
  readonly catalogueSuggestions: CatalogueSuggestions;
  readonly approvals: ApprovalGate;
  readonly learning: BagLearningV2Ports;
};
