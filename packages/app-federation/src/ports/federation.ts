// SPDX-License-Identifier: Apache-2.0
// Consumer-owned ports for mounted brain sync, promotion, the flywheel and repository shadows.

import type { Tx, UseCaseContext } from '@ambrosio/app-kit';
import type {
  LineageNode,
  OkfBundle,
  OkfDocument,
  PromotionPayload,
  ShadowUnit,
} from '@ambrosio/domain-federation';
import type { Result } from '@ambrosio/kernel';
import type { BrainScopeValue, FederatedBrainMount } from '@ambrosio/schemas';

export type MountRef = {
  readonly brainId: BrainScopeValue;
  readonly accessMode: FederatedBrainMount['accessMode'];
};

export type SyncDelta = {
  readonly etag: string;
  readonly bundle: OkfBundle;
};

/** Signed delta transport; the adapter verifies the signature and the entity tag. */
export interface FederationSyncPort {
  fetchDelta(mount: MountRef, etag: string | null): Promise<Result<SyncDelta | 'not_modified'>>;
  pushOutbox(mount: MountRef, bundle: OkfBundle): Promise<Result<{ etag: string }>>;
}

export interface MountReplicaRepository {
  listMounts(tx: Tx): Promise<Result<readonly FederatedBrainMount[]>>;
  applyDelta(tx: Tx, brainId: string, delta: SyncDelta): Promise<Result<{ applied: number }>>;
  lastEtag(tx: Tx, brainId: string): Promise<Result<string | null>>;
  /** The bundle the local replica currently serves for a mounted brain. */
  currentBundle(tx: Tx, brainId: string): Promise<Result<OkfBundle>>;
}

/** Which brains the project may write to; answers from the compiled project routing envelope. */
export interface ProjectBindingReader {
  writableTeamBrains(tx: Tx, projectId: string): Promise<Result<readonly BrainScopeValue[]>>;
}

export type LineageReport = {
  readonly sourceBrain: BrainScopeValue;
  readonly rootLineageIds: readonly string[];
  readonly nodes: readonly LineageNode[];
};

/** Walks evidence and causal ancestry at any depth. */
export interface PromotionLineagePort {
  ancestry(ctx: UseCaseContext, unitKey: string): Promise<Result<LineageReport>>;
}

export type ExternalSecretScan =
  { readonly status: 'clean' } | { readonly status: 'findings'; readonly count: number };

/** Content screening beyond the built-in patterns; a failure to run blocks the promotion. */
export interface PromotionScreeningPort {
  sensitiveTerms(ctx: UseCaseContext): Promise<Result<readonly string[]>>;
  externalSecretScan(
    ctx: UseCaseContext,
    payload: PromotionPayload,
  ): Promise<Result<ExternalSecretScan>>;
}

export type TeamOutboxProposal = {
  readonly id: string;
  readonly sourceBrainId: BrainScopeValue;
  readonly targetBrainId: BrainScopeValue;
  readonly unitKey: string;
  readonly baseRev: number;
  readonly payload: PromotionPayload;
  readonly payloadHash: string;
  readonly status: 'staged';
  readonly approvalId: string | null;
  readonly stagedAt: string;
  readonly stagedBy: string;
};

export interface TeamOutboxPort {
  stage(tx: Tx, proposal: TeamOutboxProposal): Promise<Result<void>>;
}

export interface JitterSource {
  /** Uniform in [0, 1). */
  nextUnit(): number;
}

/** Positive check that an actor id names a person. */
export interface HumanActorPolicy {
  isHuman(actor: string): boolean;
}

export type CorrectionCluster = {
  readonly id: string;
  readonly summary: string;
  readonly corrections: readonly string[];
};

export type FailureCase = {
  readonly id: string;
  readonly description: string;
};

export type OkfDiff = {
  readonly document: OkfDocument;
  readonly rationale: string;
};

export type ReplayOutcome = {
  readonly passed: boolean;
  readonly detail: string;
};

export type ProbeOutcome = {
  readonly passed: boolean;
  readonly failures: readonly string[];
};

/** Redacted corrections and the failures they came from, clustered for one mounted brain. */
export interface CorrectionSource {
  clusters(
    ctx: UseCaseContext,
    brainId: string,
  ): Promise<
    Result<{
      readonly clusters: readonly CorrectionCluster[];
      readonly failures: readonly FailureCase[];
    }>
  >;
}

/** Model-routed drafting; deterministic code owns every other flywheel phase. */
export interface FlywheelModels {
  draftMinimalEdit(ctx: UseCaseContext, cluster: CorrectionCluster): Promise<Result<OkfDiff>>;
}

/** Fresh zero-history harness runs with no hints. */
export interface BlindReplayPort {
  replay(
    ctx: UseCaseContext,
    failure: FailureCase,
    pack: OkfBundle,
  ): Promise<Result<ReplayOutcome>>;
  regressionProbes(ctx: UseCaseContext, pack: OkfBundle): Promise<Result<ProbeOutcome>>;
}

export type ShadowFiles = ReadonlyMap<string, string>;

export interface ShadowWriter {
  write(wsSlug: string, repoSlug: string, files: ShadowFiles): Promise<Result<void>>;
}

export type RepoRef = { readonly wsSlug: string; readonly repoSlug: string };

export interface ShadowUnitSource {
  /** Anchored units from the personal brain and every mounted brain. */
  anchoredUnits(ctx: UseCaseContext, repo: RepoRef): Promise<Result<readonly ShadowUnit[]>>;
  /** Repositories that anchor at least one of the given units. */
  reposAnchoredTo(
    ctx: UseCaseContext,
    unitKeys: readonly string[],
  ): Promise<Result<readonly RepoRef[]>>;
}

export interface WorktreeCleanlinessProbe {
  /** Lines of `git status --porcelain --ignored`. */
  porcelainIgnored(worktreePath: string): Promise<Result<readonly string[]>>;
}

export type TrackedPolicy = {
  readonly fileName: 'AGENTS.md' | 'CLAUDE.md';
  readonly text: string;
} | null;

export interface TrackedPolicyReader {
  read(worktreePath: string): Promise<Result<TrackedPolicy>>;
}
