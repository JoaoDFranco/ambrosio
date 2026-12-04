// SPDX-License-Identifier: Apache-2.0
// Ports of the seven-stage Dream cycle: run leases and checkpoints, the episode cursor, graph lint,
// the model cache and models, host conditions, contest re-checks and T3 probes.

import type { Tx, UseCaseContext } from '@ambrosio/app-kit';
import type {
  Classification,
  Confidence,
  DokLevel,
  DreamExecutionMode,
  HalfLife,
  Neighbour,
  SummaryChild,
  SummarySentence,
} from '@ambrosio/domain-knowledge';
import type { Iso8601, Page, Result } from '@ambrosio/kernel';
import type { KnowledgeUnitScope, LiftTier } from '@ambrosio/schemas';

import type { UnitProposalPayload } from './knowledge';

export type DreamStage = 1 | 2 | 3 | 4 | 5 | 6 | 7;

export type DreamRunStatus = 'running' | 'paused' | 'completed' | 'failed' | 'budget_stopped';

export type DreamRunRow = {
  readonly id: string;
  readonly workspaceId: string;
  readonly mode: DreamExecutionMode;
  readonly scope: string | null;
  readonly stage: DreamStage;
  readonly stagesPlanned: readonly DreamStage[];
  readonly status: DreamRunStatus;
  readonly leaseEpoch: number;
  readonly leaseHolder: string;
  readonly leaseExpiresAt: Iso8601;
  readonly startedAt: Iso8601;
  /** Milliseconds the run has actively worked; time spent paused is not counted. */
  readonly activeMs: number;
};

export type StageCheckpoint = {
  readonly runId: string;
  readonly stage: DreamStage;
  readonly batchIndex: number;
  readonly lastSourceId: string | null;
  readonly stageOutputHash: string;
  readonly leaseEpoch: number;
};

export interface DreamRunRepository {
  /**
   * Takes the workspace lease. With `resumeRunId` it re-leases that unfinished run, keeping its
   * id; otherwise it opens a new run. Either way the workspace-wide epoch moves up by one and the
   * run takes the new value, so every earlier holder is fenced out. Returns null when another live
   * lease exists.
   */
  acquireLease(
    tx: Tx,
    input: {
      readonly workspaceId: string;
      readonly holder: string;
      readonly mode: DreamExecutionMode;
      readonly scope: string | null;
      readonly stagesPlanned: readonly DreamStage[];
      readonly resumeRunId: string | null;
      readonly ttlMs: number;
      readonly now: Iso8601;
    },
  ): Promise<Result<DreamRunRow | null>>;
  /**
   * Extends the lease and records the run's active time. Returns false when the lease expired,
   * belongs to another holder or its epoch is no longer the workspace's current one.
   */
  renewLease(
    tx: Tx,
    input: {
      readonly runId: string;
      readonly holder: string;
      readonly epoch: number;
      readonly activeMs: number;
      readonly now: Iso8601;
      readonly ttlMs: number;
    },
  ): Promise<Result<boolean>>;
  /** Fails with `conflict` when the checkpoint epoch is not the workspace's current epoch. */
  commitCheckpoint(tx: Tx, checkpoint: StageCheckpoint): Promise<Result<void>>;
  latestCheckpoint(tx: Tx, runId: string): Promise<Result<StageCheckpoint | null>>;
  setStatus(
    tx: Tx,
    input: { readonly runId: string; readonly epoch: number; readonly status: DreamRunStatus },
  ): Promise<Result<void>>;
  get(tx: Tx, runId: string): Promise<Result<DreamRunRow | null>>;
  /** Newest run first. */
  list(tx: Tx, workspaceId: string, limit: number): Promise<Result<readonly DreamRunRow[]>>;
}

/** One episode (a recorded source) waiting for consolidation. */
export type EpisodeRef = {
  readonly sourceId: string;
  readonly scope: string;
  readonly text: string;
  readonly contentHash: string;
  /** Units the episode cited or touched. */
  readonly citedUnitIds: readonly string[];
};

export interface DreamSourceCursor {
  /** Episodes not yet consolidated, ordered by source id, strictly after the cursor. */
  unconsolidated(
    tx: Tx,
    input: {
      readonly workspaceId: string;
      readonly afterSourceId: string | null;
      readonly limit: number;
    },
  ): Promise<Result<readonly EpisodeRef[]>>;
  markConsolidated(
    tx: Tx,
    input: { readonly sourceIds: readonly string[]; readonly runId: string; readonly at: Iso8601 },
  ): Promise<Result<void>>;
}

export const GRAPH_LINT_KINDS = [
  'relation_to_deprecated_without_successor',
  'orphan_accepted_unit',
  'evidence_only_withdrawn',
  'evidence_only_synthetic',
  'missing_v2_field',
  'duplicate_key',
] as const;
export type GraphLintKind = (typeof GRAPH_LINT_KINDS)[number];

export type GraphLintFinding = {
  readonly kind: GraphLintKind;
  readonly unitId: string;
  readonly detail: string;
};

/** The six read-only graph checks. */
export interface BrainGraphLintRepository {
  lint(tx: Tx, workspaceId: string): Promise<Result<readonly GraphLintFinding[]>>;
}

export type DreamCacheKey = {
  readonly stage: DreamStage;
  readonly inputSha256: string;
  readonly modelProfile: string;
};

export interface DreamModelCache {
  get(key: DreamCacheKey): Promise<Result<unknown>>;
  put(key: DreamCacheKey, value: unknown): Promise<Result<void>>;
}

export type CandidateEvidence = {
  readonly locator: unknown;
  readonly quote: string | null;
  readonly stance: 'supports' | 'contradicts' | 'mentions';
};

/** A unit assertion a model proposes from one episode. It is untrusted data. */
export type CandidateDraft = {
  readonly unitKey: string;
  readonly flavour: string;
  readonly schemaId: string;
  readonly assertion: string;
  readonly value: string | null;
  readonly statement: string;
  readonly body: Readonly<Record<string, unknown>>;
  readonly scope: KnowledgeUnitScope;
  readonly dok: DokLevel | null;
  readonly classification: Classification;
  readonly halfLife: HalfLife;
  readonly confidence: Confidence;
  readonly validFrom: string | null;
  readonly validTo: string | null;
  readonly evidence: readonly CandidateEvidence[];
};

export type CandidateRequest = {
  readonly workspaceId: string;
  readonly episode: EpisodeRef;
  readonly modelProfile: string;
};

export type SummaryChildView = {
  readonly unitId: string;
  readonly revisionId: string;
  readonly key: string;
  readonly text: string;
};

export type SummaryRequest = {
  readonly workspaceId: string;
  readonly scope: string;
  readonly children: readonly SummaryChildView[];
  readonly modelProfile: string;
};

export type SummaryDraft = { readonly sentences: readonly SummarySentence[] };

export interface DreamModels {
  extractCandidates(input: CandidateRequest): Promise<Result<readonly CandidateDraft[]>>;
  draftSummary(input: SummaryRequest): Promise<Result<SummaryDraft>>;
}

export type HostSnapshot = {
  readonly uptimeSinceWakeMs: number;
  readonly cpuPercent: number;
  readonly thermal: 'nominal' | 'fair' | 'serious' | 'critical';
  readonly onAc: boolean;
  readonly batteryPercent: number | null;
  readonly userIdleMs: number;
};

export interface HostConditions {
  snapshot(): Promise<Result<HostSnapshot>>;
}

export type PendingContestRef = { readonly contestId: string; readonly incumbentUnitId: string };

/** Dream-pool, read-only view of pending contests. */
export interface ContestRecheckReader {
  pendingFor(tx: Tx, unitIds: readonly string[]): Promise<Result<readonly PendingContestRef[]>>;
  /** True while the incumbent's visible revision keeps a live, non-synthetic evidence row. */
  incumbentHolds(tx: Tx, unitId: string): Promise<Result<boolean>>;
}

/** Consumer-owned bridge to the contest service on the review pool. */
export interface ContestRecheckPort {
  recordRecheck(
    ctx: UseCaseContext,
    input: { readonly contestId: string; readonly incumbentHolds: boolean },
  ): Promise<Result<{ readonly state: 'pending' | 'rejected' | 'opened' }>>;
}

export type DirtyReason = 'lint' | 'contest_recheck' | 'recurrence';
export type DirtyEntry = { readonly unitId: string; readonly reason: DirtyReason };

/** Units the next Dream stages look at again. Entries are idempotent per (unit, reason). */
export interface DreamDirtyStore {
  list(tx: Tx, workspaceId: string): Promise<Result<readonly DirtyEntry[]>>;
  add(tx: Tx, workspaceId: string, entries: readonly DirtyEntry[]): Promise<Result<void>>;
  remove(tx: Tx, workspaceId: string, entry: DirtyEntry): Promise<Result<void>>;
}

export type DreamUnitView = {
  readonly id: string;
  readonly key: string;
  readonly flavour: string;
  readonly schemaId: string;
  readonly revisionId: string;
  readonly rev: number;
  readonly statement: string;
  readonly body: Readonly<Record<string, unknown>>;
  readonly scope: KnowledgeUnitScope;
  readonly dok: DokLevel | null;
  readonly classification: Classification;
  readonly halfLife: HalfLife;
  readonly confidence: Confidence;
  readonly tier: LiftTier | null;
  readonly locked: boolean;
};

export type NeighbourContext = {
  readonly neighbours: readonly Neighbour[];
  /** Unit key of every neighbour, by unit id. */
  readonly neighbourKeys: Readonly<Record<string, string>>;
};

/** A group of child units a DOK2 summary covers. */
export type ChapterView = {
  readonly scope: string;
  readonly unitScope: KnowledgeUnitScope;
  readonly flavour: string;
  readonly schemaId: string;
  readonly classification: Classification;
  readonly children: readonly SummaryChildView[];
  readonly existingSummaryIds: readonly string[];
};

export type SummaryChildLookup = Readonly<Record<string, SummaryChild>>;

export interface DreamUnitReader {
  activeUnits(
    tx: Tx,
    workspaceId: string,
    scope: string | null,
  ): Promise<Result<readonly DreamUnitView[]>>;
  neighbours(
    tx: Tx,
    workspaceId: string,
    candidate: CandidateDraft,
  ): Promise<Result<NeighbourContext>>;
  chapters(
    tx: Tx,
    workspaceId: string,
    scope: string | null,
  ): Promise<Result<readonly ChapterView[]>>;
}

export type MorningTriage = {
  readonly runId: string;
  readonly dirtyByReason: Readonly<Record<DirtyReason, number>>;
  readonly lintByKind: Readonly<Record<GraphLintKind, number>>;
  readonly unconsolidated: number;
  readonly unitLinks: readonly string[];
};

/** Stores the deterministic morning triage for the review inbox. */
export interface MorningTriageSink {
  write(tx: Tx, workspaceId: string, triage: MorningTriage): Promise<Result<void>>;
}

export type T3Probe = {
  readonly id: string;
  readonly prompt: string;
  readonly expected: string;
};

export interface T3ProbeRunner {
  runZeroShot(input: {
    readonly unitId: string;
    readonly unitBody: string;
    readonly unitBodySha256: string;
    readonly probes: readonly T3Probe[];
    readonly modelProfile: string;
  }): Promise<Result<readonly { readonly probeId: string; readonly score: number }[]>>;
}

/** A unit with the tier facts the retirement runner reads; it carries units of every tier. */
export type T3UnitView = {
  readonly unitId: string;
  readonly key: string;
  readonly rev: number;
  readonly tier: LiftTier | null;
  readonly locked: boolean;
  /** The appendix text the zero-shot probes replace. */
  readonly body: string;
  readonly probes: readonly T3Probe[];
  /** The visible revision as a unit payload, the base of a retirement proposal. */
  readonly payload: UnitProposalPayload;
};

export interface T3UnitSource {
  list(
    tx: Tx,
    workspaceId: string,
    page: { readonly cursor: string | null; readonly limit: number },
  ): Promise<Result<Page<T3UnitView>>>;
}

/** Whether the cloud replica toggle is on; the toggle registry is owned outside this package. */
export interface CloudReplicaGate {
  enabled(): Promise<Result<boolean>>;
}

/** Model spend of one run in US dollars. */
export interface DreamSpendMeter {
  spentUsd(runId: string): Promise<Result<number>>;
}
