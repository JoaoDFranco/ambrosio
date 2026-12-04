// SPDX-License-Identifier: Apache-2.0
// Ports of source events, the privacy purge and the unit-state writes they cause. Every method
// runs on a review-pool transaction unless it says otherwise.

import type { Tx, UseCaseContext } from '@ambrosio/app-kit';
import type { Classification, SupportEvidence } from '@ambrosio/domain-knowledge';
import type { Iso8601, Result } from '@ambrosio/kernel';
import type { SourceEventKind } from '@ambrosio/schemas';

import type { ValidatedProposalPipeline } from '../validated-proposal-pipeline';
import type { PoolUnitOfWork, SourceStore } from './ingest';
import type { UnitRepository } from './knowledge';

/** One evidence row of a unit before its authority weight is derived. */
export type SupportEvidenceRow = Omit<SupportEvidence, 'weight'> & { readonly flavour: string };

export type SourceEventInput = {
  readonly sourceId: string;
  readonly kind: 'deleted' | 'corrected' | 'reclassified' | 'access_narrowed';
  readonly actor: 'owner' | 'connector' | 'system';
  /** True when the owner recorded the event. */
  readonly ownerAction: boolean;
  /** True when a connector reports an upstream automatic deletion. */
  readonly retentionExpiry: boolean;
  readonly newClassification: Classification | null;
  readonly reason: string;
};

export interface SourceEventRepository {
  append(
    tx: Tx,
    event: {
      readonly sourceId: string;
      readonly sourceKey: string;
      readonly kind: SourceEventKind;
      readonly actor: string;
      readonly newClassification: Classification | null;
      readonly reason: string;
      readonly at: Iso8601;
    },
  ): Promise<Result<{ eventId: string }>>;
  /**
   * The new classification of the latest `reclassified` or `access_narrowed` event of the source,
   * else the classification of the source row; null when the row does not exist.
   */
  currentClassification(tx: Tx, sourceId: string): Promise<Result<Classification | null>>;
  /** A `purged` event whose source id is this id, so the row still exists and the delete has not run. */
  hasPurgedFor(tx: Tx, sourceId: string): Promise<Result<boolean>>;
  /** Looks an event up by source key, which survives the delete that clears the source id. */
  hasKind(tx: Tx, sourceKey: string, kind: SourceEventKind): Promise<Result<boolean>>;
}

export interface EvidenceRepository {
  /** Ids of units with live evidence from the source on any revision, visible or staged, ascending. */
  dependentsOf(tx: Tx, sourceId: string): Promise<Result<readonly string[]>>;
  hasLiveEvidence(tx: Tx, sourceId: string): Promise<Result<boolean>>;
  /** Units reached through `depends_on`, `refines`, `part_of` and summary-child relations. */
  relationDependentsOf(tx: Tx, unitIds: readonly string[]): Promise<Result<readonly string[]>>;
  /** One exclusive advisory lock per source id in ascending order. */
  lockSourcesExclusive(tx: Tx, sourceIds: readonly string[]): Promise<Result<void>>;
  /** Sets `withdrawn_at` on every live evidence row of the source and returns the affected unit ids. */
  withdrawForSource(tx: Tx, sourceId: string, at: Iso8601): Promise<Result<readonly string[]>>;
  /**
   * The evidence of the unit's visible revision that the support recomputation reads. Rows carry
   * the unit's flavour so the service, not the adapter, derives the authority weight.
   */
  supportInputs(tx: Tx, unitId: string): Promise<Result<readonly SupportEvidenceRow[]>>;
}

export interface UnitStatePort {
  /** `SELECT ... FOR UPDATE` in ascending id order. */
  lockUnits(tx: Tx, unitIds: readonly string[]): Promise<Result<void>>;
  /** Recomputes `confidence` from the unit's non-withdrawn evidence. */
  clearDisputed(tx: Tx, unitIds: readonly string[]): Promise<Result<void>>;
  markDisputed(tx: Tx, unitIds: readonly string[]): Promise<Result<void>>;
  /** Returns the effective classification the database computed; the service never recomputes it. */
  tighten(
    tx: Tx,
    unitIds: readonly string[],
  ): Promise<
    Result<readonly { readonly unitId: string; readonly effectiveClassification: Classification }[]>
  >;
  markStale(tx: Tx, unitIds: readonly string[]): Promise<Result<void>>;
}

export interface DreamDirtySet {
  add(
    tx: Tx,
    unitIds: readonly string[],
    reason: 'source_event' | 'contest_recheck',
  ): Promise<Result<void>>;
}

export interface PrivacyPurgePort {
  /** Privacy pool, its own transaction: step two of a purge, after the review transaction. */
  deleteSource(tx: Tx, sourceId: string): Promise<Result<void>>;
  /** Review pool, read-only: `purged` events whose source id is not null. */
  listPending(
    tx: Tx,
    limit: number,
  ): Promise<Result<readonly { readonly sourceId: string; readonly snapshotSha256: string }[]>>;
}

/** Removes the snapshot file and its converted markdown; a file that is already gone counts as erased. */
export interface SourceFileEraser {
  erase(sourceId: string): Promise<Result<void>>;
}

export interface RetractionCascadePort {
  apply(
    tx: Tx,
    ctx: UseCaseContext,
    input: {
      readonly withdrawnSourceIds: readonly string[];
      readonly seedUnitIds: readonly string[];
      readonly alreadyProposed: readonly string[];
    },
  ): Promise<
    Result<{ readonly withdrawn: readonly string[]; readonly flaggedForReview: readonly string[] }>
  >;
}

export interface BackupLister {
  list(): Promise<Result<readonly { readonly id: string; readonly createdAt: Iso8601 }[]>>;
}

export type SourceEventPorts = {
  readonly privacyUow: PoolUnitOfWork<'privacy'>;
  readonly events: SourceEventRepository;
  readonly evidence: EvidenceRepository;
  readonly units: UnitStatePort;
  readonly dirty: DreamDirtySet;
  readonly pipeline: Pick<ValidatedProposalPipeline, 'stageDerivedInTx'>;
  readonly purge: PrivacyPurgePort;
  readonly files: SourceFileEraser;
  readonly sources: SourceStore;
  readonly retraction: RetractionCascadePort;
  /** Reads a unit and its revisions, so a re-verification proposal quotes what it would deprecate. */
  readonly unitReader: Pick<UnitRepository, 'getById' | 'listRevisions'>;
};
