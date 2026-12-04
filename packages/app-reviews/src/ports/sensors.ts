// SPDX-License-Identifier: Apache-2.0
// Consumer-owned ports for compiled sensors, the verification cockpit and the debate arena.

import type { Tx, UseCaseContext } from '@ambrosio/app-kit';
import type { Iso8601, Result } from '@ambrosio/kernel';
import type { ModelFamilyRef, VerificationVerdictV2 } from '@ambrosio/schemas';
import type { ChangedFile, CompiledSensor, SyntaxQueryEngine } from '@ambrosio/sensor-dsl';

export type CompiledSensorRow = {
  readonly id: string;
  readonly workspaceId: string;
  readonly preferenceKey: string;
  readonly version: number;
  readonly status: 'candidate' | 'replaying' | 'active' | 'rejected' | 'retired';
  readonly sensor: CompiledSensor;
  readonly replay: {
    readonly prs: number;
    readonly falsePositives: number;
    readonly fpRate: number;
  } | null;
  readonly origin: 'confirmed_instances' | 'owner_lock' | 'debate_constraint';
  readonly createdAt: Iso8601;
};

export interface CompiledSensorRepository {
  insert(tx: Tx, row: CompiledSensorRow): Promise<Result<void>>;
  update(tx: Tx, row: CompiledSensorRow, expectedVersion: number): Promise<Result<void>>;
  active(tx: Tx, workspaceId: string): Promise<Result<readonly CompiledSensorRow[]>>;
  get(tx: Tx, id: string): Promise<Result<CompiledSensorRow | null>>;
}

export interface PreferenceEvidence {
  confirmedInstances(tx: Tx, preferenceKey: string): Promise<Result<number>>;
  isOwnerLocked(tx: Tx, preferenceKey: string): Promise<Result<boolean>>;
}

export interface MergedPrCorpus {
  lastCleanMerged(
    ctx: UseCaseContext,
    input: { limit: number },
  ): Promise<Result<readonly { prNumber: number; files: readonly ChangedFile[] }[]>>;
}

export interface SyntaxEngineSource {
  engine(): Promise<Result<SyntaxQueryEngine>>;
}

export type CockpitMode = 'claim_vs_code' | 'doc_vs_schema' | 'artifact_vs_source';

/** Mirrors the exact-approval subject so the verdict writer can re-check the binding. */
export type ExactApprovalSubject = {
  readonly baseRev: number;
  readonly payloadHash: string;
  readonly groundTruthSha?: string;
};

export interface GroundTruthSource {
  codeBlobSha(
    ctx: UseCaseContext,
    input: { repo: string; path: string; ref: 'HEAD' },
  ): Promise<Result<string>>;
  schemaDdlSha(ctx: UseCaseContext, input: { asset: string }): Promise<Result<string>>;
  sourceSnapshotSha(ctx: UseCaseContext, input: { sourceId: string }): Promise<Result<string>>;
}

export type ClaimAnchor = {
  readonly claimSentenceIndex: number;
  readonly repo?: string;
  readonly path?: string;
  readonly asset?: string;
  readonly sourceId?: string;
  readonly quote?: string;
};

export interface CockpitMaterial {
  subjectClaims(
    ctx: UseCaseContext,
    input: { mode: CockpitMode; subjectId: string },
  ): Promise<
    Result<{
      baseRev: number;
      payloadHash: string;
      text: string;
      anchors: readonly ClaimAnchor[];
    }>
  >;
  codeSpan(
    ctx: UseCaseContext,
    input: { repo: string; path: string; symbol?: string },
  ): Promise<
    Result<{
      startLine: number;
      endLine: number;
      symbolExists: boolean;
      signature: string | null;
    }>
  >;
  schemaColumns(
    ctx: UseCaseContext,
    input: { asset: string },
  ): Promise<
    Result<
      readonly {
        table: string;
        column: string;
        type: string;
        partition: boolean;
        grain: string | null;
      }[]
    >
  >;
  sourceQuote(
    ctx: UseCaseContext,
    input: { sourceId: string; quote: string },
  ): Promise<Result<{ start: number; end: number } | null>>;
}

export type VerdictAction = 'verify' | 'dispute' | 'dispatch_fixer';

export interface VerdictWriter {
  /** Wired to the knowledge accept path, which re-checks the binding. */
  write(
    ctx: UseCaseContext,
    tx: Tx,
    input: {
      verdict: VerificationVerdictV2;
      binding: ExactApprovalSubject;
      liveGroundTruthSha: string;
      claimId: string;
      action: VerdictAction;
      correction?: string;
    },
  ): Promise<Result<void>>;
}

export type DebateSide = 'author' | 'refuter';

export type DebateTurnRequest = {
  readonly specId: string;
  readonly round: number;
  readonly history: readonly { readonly side: DebateSide; readonly text: string }[];
  readonly personaSkin?: { readonly id: string };
};

export interface DebateTurns {
  author(input: DebateTurnRequest): Promise<Result<string>>;
  refuter(input: DebateTurnRequest): Promise<Result<string>>;
}

export interface CriticSelector {
  critic(
    ctx: UseCaseContext,
    author: ModelFamilyRef,
  ): Promise<Result<{ family: ModelFamilyRef; banners: readonly string[] }>>;
}

export type DebateTurnRecord = {
  readonly round: number;
  readonly side: DebateSide;
  readonly text: string;
  readonly truncated: boolean;
  readonly critiqueId: string | null;
};

export type DebateCritique = {
  readonly id: string;
  readonly hash: string;
  readonly text: string;
  readonly status: 'open' | 'agreed' | 'dismissed' | 'hard_constraint';
  readonly reason: string | null;
};

export type DebateLintRecord = {
  readonly round: number;
  readonly side: DebateSide;
  readonly violations: readonly string[];
  readonly dropped: boolean;
};

export type DebateRow = {
  readonly id: string;
  readonly workspaceId: string;
  readonly specId: string;
  readonly version: number;
  readonly authorFamily: ModelFamilyRef;
  readonly criticFamily: ModelFamilyRef;
  readonly banners: readonly string[];
  readonly personaSkin: { readonly id: string } | null;
  readonly round: number;
  readonly status: 'open' | 'max_rounds';
  readonly turns: readonly DebateTurnRecord[];
  readonly critiques: readonly DebateCritique[];
  readonly suppressedCritiques: number;
  readonly lintRecords: readonly DebateLintRecord[];
  readonly createdAt: Iso8601;
};

export type DebateView = DebateRow;

export interface DebateRepository {
  insert(tx: Tx, row: DebateRow): Promise<Result<void>>;
  update(tx: Tx, row: DebateRow, expectedVersion: number): Promise<Result<void>>;
  get(tx: Tx, id: string): Promise<Result<DebateRow | null>>;
  dismissedCritiqueHashes(tx: Tx, specId: string): Promise<Result<ReadonlySet<string>>>;
}

export interface SpecAmendments {
  amend(
    ctx: UseCaseContext,
    input: { specId: string; text: string; reason: string },
  ): Promise<Result<{ proposalId: string }>>;
  addHardConstraint(
    ctx: UseCaseContext,
    input: { specId: string; constraint: string },
  ): Promise<Result<void>>;
}
