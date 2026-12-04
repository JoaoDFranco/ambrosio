// SPDX-License-Identifier: Apache-2.0
// Ports of decision intelligence, provenance export, entity alias merging, the prioritised ingest
// queue and the shadow vector index. The application owns them and adapters implement them.

import type { Tx, UseCaseContext } from '@ambrosio/app-kit';
import type { ProvGraph } from '@ambrosio/book-compiler';
import type { BadgeInput, Classification, SupportGraph } from '@ambrosio/domain-knowledge';
import type { ErrorCode, Iso8601, Result } from '@ambrosio/kernel';
import type { DecisionEdge, DecisionTraceNode } from '@ambrosio/schemas';

/** The read-only handle of a repository query; it is the same opaque handle a transaction is. */
export type ReadScope = Tx;

/** A unit id in rank order within one candidate list. */
export type RankedId = string;

export type DecisionChainResult = {
  readonly unitKey: string;
  readonly direction: 'upstream' | 'downstream';
  readonly nodes: readonly DecisionTraceNode[];
};

/** A support graph plus the origin keys whose evidence was withdrawn by the triggering event. */
export type RetractionGraph = SupportGraph & {
  readonly withdrawnOriginKeys: readonly string[];
};

export type ChainQuery = {
  readonly unitKey: string;
  readonly maxHops: number;
  readonly ceiling: Classification;
  readonly watermark: string | null;
};

/** Decides how much a caller may read; callers never choose their own ceiling or watermark. */
export interface DecisionReadPolicy {
  readCeiling(conn: ReadScope, ctx: UseCaseContext): Promise<Result<Classification>>;
  /** The pinned changeset watermark of the caller's run, or null when it reads at head. */
  readWatermark(conn: ReadScope, ctx: UseCaseContext): Promise<Result<string | null>>;
}

export interface DecisionGraphRepository {
  /**
   * Edges that touch any of the units, including every edge reachable from them through other
   * edges (the transitive closure), so acyclicity can be decided inside the transaction.
   */
  edgesTouching(tx: Tx, unitIds: readonly string[]): Promise<Result<readonly DecisionEdge[]>>;
  /** Locks the units in ascending id order. */
  lockUnits(tx: Tx, unitIds: readonly string[]): Promise<Result<void>>;
  insertEdge(tx: Tx, edge: DecisionEdge): Promise<Result<void>>;
  /** Classification and watermark filters apply at every hop. */
  trace(conn: ReadScope, input: ChainQuery): Promise<Result<DecisionChainResult>>;
  impact(conn: ReadScope, input: ChainQuery): Promise<Result<DecisionChainResult>>;
  precedentCandidates(
    conn: ReadScope,
    input: { scenario: string; ceiling: Classification; limit: number },
  ): Promise<Result<{ lexical: readonly RankedId[]; vector: readonly RankedId[] }>>;
  /** Dependants through depends-on, part-of, summary-child and causal edges, with origin support. */
  dependantsGraph(
    tx: Tx,
    input: { seedUnitIds: readonly string[]; withdrawnSourceIds: readonly string[] },
  ): Promise<Result<RetractionGraph>>;
  /** Writes through the caller's review transaction: confidence stale plus the withdrawn flag. */
  markUpstreamWithdrawn(tx: Tx, unitIds: readonly string[], at: Iso8601): Promise<Result<void>>;
}

/** Everything the corroboration badge reads about one unit, without any model call. */
export interface BadgeInputReader {
  load(conn: ReadScope, unitId: string): Promise<Result<BadgeInput | null>>;
}

export type ProvScope = {
  readonly kind: 'project' | 'changeset' | 'decision';
  readonly id: string;
};

export interface ProvGraphReader {
  /** An unknown scope id is `not_found`; a known scope without nodes is an empty graph. */
  load(conn: ReadScope, scope: ProvScope, ceiling: Classification): Promise<Result<ProvGraph>>;
}

export type AliasCandidate = {
  readonly aliasId: string;
  readonly entityId: string;
  readonly alias: string;
  readonly evidenceCount: number;
};

export type EvidenceLinkSnapshot = {
  readonly evidenceId: string;
  readonly aliasId: string;
  readonly entityId: string;
};

export type MergeLedgerRow = {
  readonly id: string;
  readonly canonicalEntityId: string;
  readonly aliasIds: readonly string[];
  /** The entity each alias belonged to before the merge. */
  readonly priorEntities: readonly { aliasId: string; entityId: string }[];
  readonly evidenceSnapshot: readonly EvidenceLinkSnapshot[];
  readonly mergedAt: Iso8601;
  readonly reversedAt: Iso8601 | null;
};

/** The payload of an accepted entity merge proposal. */
export type EntityMergePayload = {
  readonly canonicalEntityId: string;
  readonly aliasIds: readonly string[];
};

export interface EntityAliasRepository {
  candidates(
    tx: Tx,
    workspaceId: string,
    limit: number,
  ): Promise<Result<readonly AliasCandidate[]>>;
  /** The evidence links currently attached to the aliases, read before a merge is applied. */
  evidenceLinks(
    tx: Tx,
    aliasIds: readonly string[],
  ): Promise<Result<readonly EvidenceLinkSnapshot[]>>;
  applyMerge(
    tx: Tx,
    input: {
      canonicalEntityId: string;
      aliasIds: readonly string[];
      ledgerId: string;
      priorEntities: readonly { aliasId: string; entityId: string }[];
      evidenceSnapshot: readonly EvidenceLinkSnapshot[];
      at: Iso8601;
    },
  ): Promise<Result<void>>;
  ledger(tx: Tx, ledgerId: string): Promise<Result<MergeLedgerRow | null>>;
  /** Puts the aliases back exactly as snapshotted; it never rewrites evidence source ids. */
  restore(tx: Tx, row: MergeLedgerRow, at: Iso8601): Promise<Result<void>>;
}

export type IngestLane = 'live' | 'backfill';

export type IngestJob = {
  readonly id: string;
  readonly workspaceId: string;
  readonly lane: IngestLane;
  readonly originKey: string;
  readonly sourceId: string;
  readonly seq: number;
  /** Attempts already made and failed. */
  readonly attempts: number;
};

export interface IngestQueue {
  /** The next sequence number for the origin key, one past the highest enqueued. */
  nextSeq(tx: Tx, workspaceId: string, originKey: string): Promise<Result<number>>;
  enqueue(
    tx: Tx,
    job: {
      id: string;
      workspaceId: string;
      lane: IngestLane;
      originKey: string;
      sourceId: string;
      seq: number;
    },
  ): Promise<Result<void>>;
  /** Live jobs first; at most `maxBackfill` backfill jobs and only when no live job is due. */
  claimNext(
    tx: Tx,
    input: { workspaceId: string; now: Iso8601; maxBackfill: number },
  ): Promise<Result<readonly IngestJob[]>>;
  recordAttempt(
    tx: Tx,
    input: { jobId: string; attempt: number; error: ErrorCode; nextAt: Iso8601 },
  ): Promise<Result<void>>;
  deadLetter(
    tx: Tx,
    input: { jobId: string; stage: string; error: ErrorCode; payloadRef: string; at: Iso8601 },
  ): Promise<Result<void>>;
  replay(tx: Tx, dlqIds: readonly string[]): Promise<Result<number>>;
  complete(tx: Tx, jobId: string): Promise<Result<void>>;
}

/** Ingests one stored source and stores the vectors of its chunks. */
export interface SourceIngestor {
  ingest(
    ctx: UseCaseContext,
    sourceId: string,
  ): Promise<Result<{ readonly chunks: readonly string[] }>>;
  storeEmbeddings(
    ctx: UseCaseContext,
    input: {
      sourceId: string;
      vectors: readonly Float32Array[];
      modelVersion: string;
    },
  ): Promise<Result<void>>;
}

export interface EmbedBatcher {
  embed(input: {
    texts: readonly string[];
    modelProfile: string;
  }): Promise<Result<{ vectors: readonly Float32Array[]; modelVersion: string }>>;
}

export type IndexStorage = 'float32' | 'halfvec' | 'int8_binary_rescore';
export type IndexStatus = 'building_shadow' | 'evaluating' | 'active' | 'retired' | 'rejected';

export type IndexRegistryRow = {
  readonly id: string;
  readonly workspaceId: string;
  readonly modelProfile: string;
  readonly storage: IndexStorage;
  readonly status: IndexStatus;
};

export interface VectorIndexRegistry {
  active(tx: Tx, workspaceId: string): Promise<Result<IndexRegistryRow | null>>;
  /** The most recently retired index, which a rollback restores. */
  latestRetired(tx: Tx, workspaceId: string): Promise<Result<IndexRegistryRow | null>>;
  createShadow(
    tx: Tx,
    row: { id: string; workspaceId: string; modelProfile: string; storage: IndexStorage },
  ): Promise<Result<void>>;
  setStatus(tx: Tx, id: string, status: IndexStatus): Promise<Result<void>>;
  /** Moves the live alias to the promoted index in one atomic step. */
  swap(
    tx: Tx,
    input: { workspaceId: string; promoteId: string; retireId: string | null },
  ): Promise<Result<void>>;
}

export interface ShadowIndexBuilder {
  build(input: {
    indexId: string;
    modelProfile: string;
    signal?: AbortSignal;
  }): Promise<Result<{ chunks: number }>>;
}

export interface RetrievalEvalGate {
  compare(input: {
    baselineIndexId: string | null;
    candidateIndexId: string;
  }): Promise<Result<{ recallAt10Delta: number; ndcgDelta: number; passed: boolean }>>;
}
