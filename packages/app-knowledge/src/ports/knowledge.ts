// SPDX-License-Identifier: Apache-2.0
// Persistence ports for knowledge units, proposals and the brain mirror.

import type { Tx } from '@ambrosio/app-kit';
import type { KnowledgeUnit, KuEvidence, KuRevision, UnitStatus } from '@ambrosio/domain-knowledge';
import type { AppError, Iso8601, Page, Result } from '@ambrosio/kernel';
import type {
  AdaptationLocus,
  AuthorityClass,
  KuRelationType,
  ProposalKind,
  ProposalOpV2,
  ProposalStatus,
  ProposalValidation,
  RiskClass,
  TimePrecision,
  VerificationVerdict,
} from '@ambrosio/schemas';

import type { UnitIdentity } from './accept';

export type UnitSearchQuery = {
  readonly q?: string;
  readonly flavour?: string;
  readonly scope?: string;
  readonly status?: UnitStatus;
  readonly limit?: number;
  readonly cursor?: string;
};

export type RevisionUnitStatus = 'accepted' | 'deprecated' | 'superseded';

/** The unit state a revision establishes once its changeset is published. */
export type RevisionState = {
  readonly changesetId: string | null;
  readonly restoresChangesetId: string | null;
  readonly unitStatus: RevisionUnitStatus;
  readonly supersededBy: string | null;
  readonly humanConfirmed: boolean;
  readonly validFrom: Iso8601 | null;
  readonly validTo: Iso8601 | null;
  readonly validFromPrecision: TimePrecision | null;
  readonly validToPrecision: TimePrecision | null;
};

export type StoredRevision = KuRevision & RevisionState;

export type StoredEvidence = KuEvidence & {
  /** Content hash of the evidence source at the time the row was written. */
  readonly sourceKey: string;
  readonly supportLabel: VerificationVerdict | null;
  readonly withdrawnAt: Iso8601 | null;
};

export type NewRelation = {
  readonly fromUnitId: string;
  readonly toUnitId: string;
  readonly relation: KuRelationType;
  readonly origin: 'human' | 'machine' | 'mixed';
  readonly changesetId: string | null;
  readonly validFrom: Iso8601 | null;
  readonly validTo: Iso8601 | null;
};

export type StoredProposalEvidence = {
  readonly sourceId: string;
  readonly sourceKey: string;
  readonly locator: unknown;
  readonly spanSha256: string;
};

/**
 * Proposal fields that have no column of their own. The adapter persists them together with
 * `validation`, so a stored row maps back onto the exact proposal that was written.
 */
export type StoredProposalExtras = {
  readonly targetUnitId: string | null;
  readonly originKeys: readonly string[];
  readonly authorityClass: AuthorityClass;
  readonly flags: readonly string[];
};

export type StoredProposal = {
  readonly id: string;
  readonly workspaceId: string;
  readonly kind: ProposalKind;
  readonly op: ProposalOpV2;
  readonly producedBy: string;
  readonly rationale: string;
  readonly targetRef: string | null;
  readonly diff: Readonly<Record<string, unknown>>;
  readonly riskClass: RiskClass;
  readonly evidence: readonly StoredProposalEvidence[];
  readonly status: ProposalStatus;
  readonly decidedBy: string | null;
  readonly decidedAt: Iso8601 | null;
  readonly createdAt: Iso8601;
  readonly changesetId: string | null;
  readonly baseRev: number;
  readonly payloadHash: string;
  readonly groundTruthSha: string | null;
  readonly version: number;
  readonly supersedesProposalId: string | null;
  /** Id of the newer version that supersedes this row; derived by the repository, never written. */
  readonly supersededBy: string | null;
  readonly payload: unknown;
  readonly validation: ProposalValidation;
  readonly adaptationLocus: AdaptationLocus;
  readonly extras: StoredProposalExtras;
  /** The dream run that produced the proposal, when one did. */
  readonly dreamRunId?: string | null;
};

/** Content of a unit-bearing proposal payload after shape validation. */
export type UnitProposalPayload = {
  readonly origin: 'human' | 'machine' | 'mixed';
  readonly schemaId: string;
  readonly body: Record<string, unknown>;
  readonly statement: string;
  readonly humanStatement: string | null;
  readonly machineStatement: string | null;
  readonly dok: KnowledgeUnit['dok'];
  readonly classification: KnowledgeUnit['classification'];
  readonly halfLife: KnowledgeUnit['halfLife'];
  readonly confidence: KnowledgeUnit['confidence'];
  readonly scope: KnowledgeUnit['scope'];
  readonly flavour?: string;
  readonly validFrom?: string | null;
  readonly validTo?: string | null;
  readonly precision?: TimePrecision | null;
  readonly rationale?: string;
  readonly evidence?: readonly PayloadEvidence[];
  readonly groundTruthSourceId?: string;
  readonly mergeAwayKeys?: readonly string[];
  readonly blueprintVersion?: string;
  readonly model?: string;
  readonly refinesUnitId?: string;
  readonly supersedesUnitId?: string;
  readonly supersedesBaseRev?: number;
  readonly relation?: KuRelationType;
  readonly toUnitId?: string;
  readonly brainScope?: string;
  readonly liftTier?: string | null;
  readonly t3Meta?: unknown;
  readonly orgRole?: string | null;
  readonly lockedUnit?: boolean;
  readonly resolvesContest?: string;
  readonly decision?: 'supersede' | 'coexist';
};

export type PayloadEvidence = {
  readonly sourceId: string;
  readonly sourceKey?: string;
  readonly locator: unknown;
  readonly quote?: string | null;
  readonly stance: KuEvidence['stance'];
};

export type ProposalListFilter = {
  readonly status?: ProposalStatus;
  readonly kind?: ProposalKind;
  /** Only proposals produced by this dream run. */
  readonly dreamRunId?: string;
  readonly limit?: number;
  readonly cursor?: string;
};

export type EvidenceListOptions = {
  /** Include rows whose source was withdrawn; the default is to omit them. */
  readonly includeWithdrawn?: boolean;
};

export interface UnitRepository {
  search(
    tx: Tx,
    workspaceId: string,
    query: UnitSearchQuery,
  ): Promise<Result<Page<KnowledgeUnit>, AppError>>;
  getByKey(
    tx: Tx,
    workspaceId: string,
    key: string,
  ): Promise<Result<KnowledgeUnit | null, AppError>>;
  getById(
    tx: Tx,
    workspaceId: string,
    unitId: string,
  ): Promise<Result<KnowledgeUnit | null, AppError>>;
  listRevisions(
    tx: Tx,
    workspaceId: string,
    unitId: string,
  ): Promise<Result<readonly StoredRevision[], AppError>>;
  getRevisionById(
    tx: Tx,
    workspaceId: string,
    revisionId: string,
  ): Promise<Result<StoredRevision | null, AppError>>;
  listEvidenceForRevision(
    tx: Tx,
    workspaceId: string,
    revisionId: string,
    options?: EvidenceListOptions,
  ): Promise<Result<readonly StoredEvidence[], AppError>>;
  maxRev(tx: Tx, unitId: string): Promise<Result<number, AppError>>;
  /** Inserts a new unit identity row; its status is `proposed` and it has no current revision. */
  insertUnit(tx: Tx, unit: KnowledgeUnit, identity: UnitIdentity): Promise<void>;
  insertRevision(tx: Tx, revision: StoredRevision): Promise<void>;
  /** Updates a unit row; the accept path never calls it. */
  updateUnit(tx: Tx, unit: KnowledgeUnit): Promise<void>;
  insertEvidence(tx: Tx, evidence: StoredEvidence): Promise<void>;
  /** Stores one `accepted` relation row; invisible until its changeset is published. */
  insertRelation(tx: Tx, relation: NewRelation): Promise<void>;
}

export interface ProposalRepository {
  insert(tx: Tx, proposal: StoredProposal): Promise<void>;
  get(tx: Tx, workspaceId: string, id: string): Promise<Result<StoredProposal | null, AppError>>;
  /** Lists proposals; a row that a newer version supersedes is excluded. */
  list(
    tx: Tx,
    workspaceId: string,
    filter: ProposalListFilter,
  ): Promise<Result<Page<StoredProposal>, AppError>>;
  /** Proposals whose payload has a top-level string `key` equal to `value`. */
  listByPayloadKey(
    tx: Tx,
    workspaceId: string,
    key: string,
    value: string,
  ): Promise<Result<readonly StoredProposal[], AppError>>;
  updateStatus(
    tx: Tx,
    proposal: StoredProposal,
    status: ProposalStatus,
    decidedBy: string | null,
    decidedAt: string | null,
    changesetId: string | null,
  ): Promise<void>;
  /**
   * Returns the proposals of an abandoned changeset to `open` and clears `decidedBy`,
   * `decidedAt` and `changesetId` on them.
   */
  reopenForChangeset(tx: Tx, changesetId: string): Promise<Result<void, AppError>>;
}

export type MirrorCommit = {
  readonly sha: string;
  readonly message: string;
};

export type MirrorCommitMeta = {
  readonly watermark: number;
  readonly unitKeys: readonly string[];
};

export interface MirrorPort {
  /** Returns whether the file content changed. */
  writeFile(path: string, content: string): Result<boolean, AppError>;
  /** Commits the written files; the adapter also regenerates the bundle for `meta.unitKeys`. */
  commit(message: string, meta: MirrorCommitMeta): Promise<Result<MirrorCommit, AppError>>;
  hasUncommittedChanges(): boolean;
}

export type KnowledgePorts = {
  readonly units: UnitRepository;
  readonly proposals: ProposalRepository;
  readonly mirror: MirrorPort;
};
