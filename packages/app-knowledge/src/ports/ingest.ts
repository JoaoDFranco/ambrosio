// SPDX-License-Identifier: Apache-2.0
// Ports of hardened ingestion: snapshots, conversion, extraction, the extraction cache and the
// proposal sinks. The application owns them and adapters implement them.

import type { Tx, UseCaseContext } from '@ambrosio/app-kit';
import type { Classification, SourceSnapshot, StructureCounts } from '@ambrosio/domain-knowledge';
import type { Iso8601, Page, Result } from '@ambrosio/kernel';
import type { AuthorityClass, ProposalV2 } from '@ambrosio/schemas';

import type { ValidatedProposalPipeline } from '../validated-proposal-pipeline';
import type { StoredProposal } from './knowledge';

/** How a source entered: the extraction profile and the retry path follow from it. */
export type IngestKind = 'document' | 'meeting_note' | 'transcript' | 'note' | 'form';

/** A snapshot with the origin and authority that decide how its evidence counts. */
export type SourceSnapshotV2 = SourceSnapshot & {
  readonly originKey: string;
  readonly authorityClass: AuthorityClass;
  readonly ingestKind: IngestKind;
};

export interface SourceStore {
  /** Idempotent on the workspace and content hash; a repeated call reports `existing: true`. */
  put(
    tx: Tx,
    snapshot: SourceSnapshotV2,
    bytes: Uint8Array,
  ): Promise<Result<{ sourceId: string; existing: boolean }>>;
  get(tx: Tx, sourceId: string): Promise<Result<SourceSnapshotV2 | null>>;
}

/**
 * One short transaction on the named role's pool. A failed result rolls the transaction back and
 * is returned unchanged; a thrown error rolls back and propagates.
 */
export interface PoolUnitOfWork<P extends 'ingest' | 'review' | 'privacy'> {
  readonly pool: P;
  run<T>(fn: (tx: Tx) => Promise<Result<T>>): Promise<Result<T>>;
}

export type IngestCheckpoint = {
  readonly id: string;
  readonly convertedMdHash: string | null;
  readonly extractionDoneAt: Iso8601 | null;
};

export interface IngestSourceRepository {
  /** Unique per workspace and blob hash; a stored converted markdown hash is never cleared. */
  upsertCheckpoint(
    tx: Tx,
    row: {
      readonly workspaceId: string;
      readonly kind: string;
      readonly blobHash: string;
      readonly classification: Classification;
      readonly convertedMdHash: string | null;
    },
  ): Promise<Result<IngestCheckpoint>>;
  /** Sets the completion time once, after every proposal of the source is staged. */
  markExtractionDone(tx: Tx, id: string, at: Iso8601): Promise<Result<void>>;
  /**
   * Checkpoints that can be resumed, oldest first: extraction has not finished and the converted
   * markdown hash is recorded. A checkpoint without converted markdown is never listed, so halted
   * conversions cannot crowd out resumable sources.
   */
  listUnfinished(
    tx: Tx,
    limit: number,
  ): Promise<Result<readonly { readonly sourceId: string; readonly ingestId: string }[]>>;
  /** The latest other source with the same kind and origin key that has a converted markdown. */
  priorSnapshotFor(
    tx: Tx,
    key: {
      readonly workspaceId: string;
      readonly kind: string;
      readonly originKey: string;
      readonly excludeSourceId: string;
    },
  ): Promise<Result<{ readonly sourceId: string; readonly convertedMdHash: string } | null>>;
}

export interface ConvertedMarkdownStore {
  put(sourceId: string, markdown: string): Promise<Result<{ sha256: string }>>;
  get(sourceId: string): Promise<Result<string | null>>;
}

/**
 * `statement` is the payload statement (the question text for a probe), `segmentSeq` the payload's
 * `segmentSeq` (0 when absent) and `expectedUnitRefs` the payload's `expectedUnitRefs` of a probe
 * (empty for any other proposal).
 */
export type IngestProposalRow = {
  readonly proposalId: string;
  readonly kind: StoredProposal['kind'];
  readonly status: 'open' | 'accepted' | 'rejected' | 'superseded';
  readonly statement: string;
  readonly unitKey: string | null;
  readonly segmentSeq: number;
  readonly probeOfSource: boolean;
  readonly expectedUnitRefs: readonly string[];
};

/** Reads the proposals whose evidence cites a source, oldest first. */
export interface IngestProposalReader {
  listBySource(
    tx: Tx,
    sourceId: string,
    page: { readonly cursor?: string; readonly limit: number },
  ): Promise<Result<Page<IngestProposalRow>>>;
}

export type UploadInput = {
  readonly bytes: Uint8Array;
  readonly mediaType: string;
  readonly fileName: string;
  readonly kind: 'document' | 'meeting_note' | 'transcript';
  readonly uri: string | null;
  readonly origin: 'human' | 'machine';
  /** Shared by the notes, transcript and summary of one meeting so they count as one origin. */
  readonly meetingId?: string;
};

export type PasteInput = {
  readonly text: string;
  readonly kind: 'document' | 'meeting_note' | 'note';
  readonly uri: string | null;
  readonly meetingId?: string;
};

export type FormInput = {
  readonly flavour: string;
  readonly fields: Readonly<Record<string, unknown>>;
  readonly scope: string;
};

export type ExtractionCacheKey = {
  readonly chunkSha256: string;
  readonly extractorProfile: string;
  readonly schemaVersion: string;
};

export type NeighbourUnit = {
  readonly unitId: string;
  readonly unitKey: string;
  readonly revisionId: string;
  readonly rev: number;
  readonly statement: string;
  readonly originKeys: readonly string[];
};

/** `unknown` stands for content that cannot be scanned; ingestion treats it as restricted. */
export type ScanClassification = Classification | 'unknown';

export interface ClassificationScanner {
  scan(input: {
    readonly bytes: Uint8Array;
    readonly mediaType: string;
  }): Promise<
    Result<{ readonly classification: ScanClassification; readonly findings: readonly string[] }>
  >;
}

export interface DocumentConverter {
  convert(input: {
    readonly bytes: Uint8Array;
    readonly mediaType: string;
  }): Promise<Result<{ readonly markdown: string; readonly rawStructure: StructureCounts }>>;
}

export type ExtractionJob = {
  readonly job: 'extraction';
  readonly profile: string;
  readonly prompt: string;
  readonly schemaId: string;
  readonly inputHash: string;
  readonly classification: Classification;
};

export interface ModelJobs {
  run(input: ExtractionJob): Promise<Result<{ readonly candidates: readonly unknown[] }>>;
}

export interface ExtractionCache {
  get(tx: Tx, key: ExtractionCacheKey): Promise<Result<readonly unknown[] | null>>;
  /** Inserts with first-writer-wins semantics. */
  put(tx: Tx, key: ExtractionCacheKey, candidates: readonly unknown[]): Promise<Result<void>>;
}

export interface IngestDedupeLookup {
  neighbours(
    tx: Tx,
    candidate: {
      readonly key: string;
      readonly statement: string;
      readonly anchors: readonly string[];
    },
  ): Promise<Result<readonly NeighbourUnit[]>>;
}

export interface DigestAlertSink {
  record(
    tx: Tx,
    alert: {
      readonly kind: 'source.conversion_failed' | 'ingest.skipped_step' | 'ingest.resume_waiting';
      readonly sourceId?: string;
      readonly detail: string;
    },
  ): Promise<Result<void>>;
}

export interface ProbeRetrievalPort {
  answer(
    ctx: UseCaseContext,
    question: string,
  ): Promise<Result<{ readonly answered: boolean; readonly unitRefs: readonly string[] }>>;
}

export interface EvalTuningSink {
  /** Idempotent by proposal id; `added` is false for a probe sent before. */
  addConfirmedProbe(
    ctx: UseCaseContext,
    probe: {
      readonly proposalId: string;
      readonly question: string;
      readonly sourceId: string;
      readonly expectedUnitRefs: readonly string[];
    },
  ): Promise<Result<{ readonly added: boolean }>>;
}

export type RegisterChallengerInput = {
  readonly candidate: ProposalV2;
  readonly incumbentUnitId: string;
  readonly originKey: string;
  readonly observedDay: string;
  readonly baseSha?: string;
  readonly synthetic: boolean;
};

export interface ContestRegistrar {
  registerChallenger(
    ctx: UseCaseContext,
    input: RegisterChallengerInput,
  ): Promise<Result<{ readonly state: 'pending' | 'opened'; readonly contestId: string }>>;
}

/** An action item found in a meeting; the owner turns it into a ticket draft, never the pipeline. */
export type TicketDraftCandidate = {
  readonly title: string;
  readonly detail: string;
  readonly segmentSeq: number;
};

/** Reports whether a stored source may still reach a model. */
export interface SourceLifecycle {
  /** The current effective classification, `'deleted'` when the source no longer exists. */
  currentClassification(sourceId: string): Promise<Result<Classification | 'deleted'>>;
}

export type IngestPorts = {
  readonly ingestUow: PoolUnitOfWork<'ingest'>;
  readonly sources: SourceStore;
  readonly converted: ConvertedMarkdownStore;
  readonly ingestSources: IngestSourceRepository;
  readonly proposals: IngestProposalReader;
  readonly scanner: ClassificationScanner;
  readonly converter: DocumentConverter;
  readonly models: ModelJobs;
  readonly cache: ExtractionCache;
  readonly dedupe: IngestDedupeLookup;
  readonly alerts: DigestAlertSink;
  readonly pipeline: Pick<
    ValidatedProposalPipeline,
    'prepare' | 'stageInTx' | 'discardInTx' | 'stageDerived'
  >;
  readonly probes: ProbeRetrievalPort;
  readonly tuning: EvalTuningSink;
  readonly contests: ContestRegistrar;
  /** When wired, checked before every extraction run; absent means the snapshot classification stands. */
  readonly sourceLifecycle?: SourceLifecycle;
};
