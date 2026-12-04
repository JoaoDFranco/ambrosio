// SPDX-License-Identifier: Apache-2.0
// In-memory fakes of the decision graph, provenance, alias, ingest queue and vector index ports.

import type { Tx, UseCaseContext } from '@ambrosio/app-kit';
import type { ProvGraph } from '@ambrosio/book-compiler';
import {
  CLASSIFICATION_RANK,
  traceDecisionChain,
  type BadgeInput,
  type Classification,
} from '@ambrosio/domain-knowledge';
import { appError, err, ok, type ErrorCode, type Iso8601, type Result } from '@ambrosio/kernel';
import type { DecisionEdge, ProposalV2 } from '@ambrosio/schemas';

import type { DerivedOutcome, ValidatedProposalPipeline } from '../validated-proposal-pipeline';
import type {
  AliasCandidate,
  BadgeInputReader,
  ChainQuery,
  DecisionChainResult,
  DecisionGraphRepository,
  DecisionReadPolicy,
  EmbedBatcher,
  EntityAliasRepository,
  EvidenceLinkSnapshot,
  IndexRegistryRow,
  IndexStatus,
  IndexStorage,
  IngestJob,
  IngestLane,
  IngestQueue,
  MergeLedgerRow,
  ProvGraphReader,
  ProvScope,
  RankedId,
  ReadScope,
  RetractionGraph,
  RetrievalEvalGate,
  ShadowIndexBuilder,
  SourceIngestor,
  VectorIndexRegistry,
} from '../ports/decision-graph';

export class FixedDecisionReadPolicy implements DecisionReadPolicy {
  ceiling: Classification = 'internal';
  watermark: string | null = null;

  readCeiling(conn: ReadScope, ctx: UseCaseContext): Promise<Result<Classification>> {
    void conn;
    void ctx;
    return Promise.resolve(ok(this.ceiling));
  }

  readWatermark(conn: ReadScope, ctx: UseCaseContext): Promise<Result<string | null>> {
    void conn;
    void ctx;
    return Promise.resolve(ok(this.watermark));
  }
}

export class InMemoryDecisionGraph implements DecisionGraphRepository {
  readonly edges: DecisionEdge[] = [];
  readonly classifications = new Map<string, Classification>();
  readonly locks: (readonly string[])[] = [];
  readonly marked: { readonly unitIds: readonly string[]; readonly at: Iso8601 }[] = [];
  readonly queries: ChainQuery[] = [];
  readonly dependantsRequests: {
    readonly seedUnitIds: readonly string[];
    readonly withdrawnSourceIds: readonly string[];
  }[] = [];
  /** Origin keys each source contributes; withdrawing the source withdraws these keys. */
  readonly originKeysBySource = new Map<string, readonly string[]>();
  lexical: readonly RankedId[] = [];
  vector: readonly RankedId[] = [];
  retraction: RetractionGraph = {
    dependants: new Map(),
    originsByUnit: new Map(),
    withdrawnOriginKeys: [],
  };

  addEdge(
    fromUnitId: string,
    toUnitId: string,
    causalKind: DecisionEdge['causalKind'] = 'CAUSED',
  ): void {
    this.edges.push({
      id: `edge-${String(this.edges.length + 1)}`,
      workspaceId: 'workspace',
      fromUnitId,
      toUnitId,
      causalKind,
      rationale: 'seeded',
      evidenceId: 'evidence',
      createdAt: '2026-01-01T00:00:00.000Z',
    });
  }

  edgesTouching(tx: Tx, unitIds: readonly string[]): Promise<Result<readonly DecisionEdge[]>> {
    void tx;
    const reached = new Set(unitIds);
    const included = new Set<string>();
    let grew = true;
    while (grew) {
      grew = false;
      for (const edge of this.edges) {
        if (included.has(edge.id)) {
          continue;
        }
        if (reached.has(edge.fromUnitId) || reached.has(edge.toUnitId)) {
          included.add(edge.id);
          reached.add(edge.fromUnitId);
          reached.add(edge.toUnitId);
          grew = true;
        }
      }
    }
    return Promise.resolve(ok(this.edges.filter((edge) => included.has(edge.id))));
  }

  lockUnits(tx: Tx, unitIds: readonly string[]): Promise<Result<void>> {
    void tx;
    this.locks.push([...unitIds]);
    return Promise.resolve(ok(undefined));
  }

  insertEdge(tx: Tx, edge: DecisionEdge): Promise<Result<void>> {
    void tx;
    this.edges.push(edge);
    return Promise.resolve(ok(undefined));
  }

  private walk(
    input: ChainQuery,
    direction: 'upstream' | 'downstream',
  ): Result<DecisionChainResult> {
    this.queries.push(input);
    const visible = (unitId: string): boolean => {
      const classification = this.classifications.get(unitId) ?? 'internal';
      return CLASSIFICATION_RANK[classification] <= CLASSIFICATION_RANK[input.ceiling];
    };
    const nodes = traceDecisionChain(this.edges, input.unitKey, direction, input.maxHops, visible);
    if (!nodes.ok) {
      return nodes;
    }
    return ok({ unitKey: input.unitKey, direction, nodes: nodes.value });
  }

  trace(conn: ReadScope, input: ChainQuery): Promise<Result<DecisionChainResult>> {
    void conn;
    return Promise.resolve(this.walk(input, 'upstream'));
  }

  impact(conn: ReadScope, input: ChainQuery): Promise<Result<DecisionChainResult>> {
    void conn;
    return Promise.resolve(this.walk(input, 'downstream'));
  }

  precedentCandidates(
    conn: ReadScope,
    input: { scenario: string; ceiling: Classification; limit: number },
  ): Promise<Result<{ lexical: readonly RankedId[]; vector: readonly RankedId[] }>> {
    void conn;
    return Promise.resolve(
      ok({
        lexical: this.lexical.slice(0, input.limit),
        vector: this.vector.slice(0, input.limit),
      }),
    );
  }

  dependantsGraph(
    tx: Tx,
    input: { seedUnitIds: readonly string[]; withdrawnSourceIds: readonly string[] },
  ): Promise<Result<RetractionGraph>> {
    void tx;
    this.dependantsRequests.push({
      seedUnitIds: [...input.seedUnitIds],
      withdrawnSourceIds: [...input.withdrawnSourceIds],
    });
    const withdrawn = new Set(input.withdrawnSourceIds);
    const withdrawnOriginKeys = [
      ...new Set([
        ...this.retraction.withdrawnOriginKeys,
        ...[...this.originKeysBySource.entries()]
          .filter(([sourceId]) => withdrawn.has(sourceId))
          .flatMap(([, keys]) => keys),
      ]),
    ];
    return Promise.resolve(ok({ ...this.retraction, withdrawnOriginKeys }));
  }

  markUpstreamWithdrawn(tx: Tx, unitIds: readonly string[], at: Iso8601): Promise<Result<void>> {
    void tx;
    this.marked.push({ unitIds: [...unitIds], at });
    return Promise.resolve(ok(undefined));
  }
}

export class InMemoryBadgeInputs implements BadgeInputReader {
  readonly inputs = new Map<string, BadgeInput>();

  load(conn: ReadScope, unitId: string): Promise<Result<BadgeInput | null>> {
    void conn;
    return Promise.resolve(ok(this.inputs.get(unitId) ?? null));
  }
}

export class InMemoryProvGraphs implements ProvGraphReader {
  readonly graphs = new Map<string, ProvGraph>();
  readonly ceilings: Classification[] = [];

  static keyOf(scope: ProvScope): string {
    return `${scope.kind}:${scope.id}`;
  }

  load(conn: ReadScope, scope: ProvScope, ceiling: Classification): Promise<Result<ProvGraph>> {
    void conn;
    this.ceilings.push(ceiling);
    const graph = this.graphs.get(InMemoryProvGraphs.keyOf(scope));
    if (graph === undefined) {
      return Promise.resolve(err(appError('not_found', 'the export scope does not exist')));
    }
    return Promise.resolve(ok(graph));
  }
}

export type AliasRow = {
  readonly aliasId: string;
  readonly entityId: string;
  readonly alias: string;
  readonly evidenceIds: readonly string[];
};

export class InMemoryEntityAliases implements EntityAliasRepository {
  rows: AliasRow[] = [];
  readonly ledgerRows = new Map<string, MergeLedgerRow>();
  evidenceOwner = new Map<string, string>();

  seed(row: AliasRow): void {
    this.rows.push(row);
    for (const evidenceId of row.evidenceIds) {
      this.evidenceOwner.set(evidenceId, row.aliasId);
    }
  }

  candidates(
    tx: Tx,
    workspaceId: string,
    limit: number,
  ): Promise<Result<readonly AliasCandidate[]>> {
    void tx;
    void workspaceId;
    return Promise.resolve(
      ok(
        this.rows.slice(0, limit).map((row) => ({
          aliasId: row.aliasId,
          entityId: row.entityId,
          alias: row.alias,
          evidenceCount: row.evidenceIds.length,
        })),
      ),
    );
  }

  evidenceLinks(
    tx: Tx,
    aliasIds: readonly string[],
  ): Promise<Result<readonly EvidenceLinkSnapshot[]>> {
    void tx;
    const wanted = new Set(aliasIds);
    return Promise.resolve(
      ok(
        this.rows
          .filter((row) => wanted.has(row.aliasId))
          .flatMap((row) =>
            row.evidenceIds.map((evidenceId) => ({
              evidenceId,
              aliasId: row.aliasId,
              entityId: row.entityId,
            })),
          ),
      ),
    );
  }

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
  ): Promise<Result<void>> {
    void tx;
    const merged = new Set(input.aliasIds);
    this.rows = this.rows.map((row) =>
      merged.has(row.aliasId) ? { ...row, entityId: input.canonicalEntityId } : row,
    );
    this.ledgerRows.set(input.ledgerId, {
      id: input.ledgerId,
      canonicalEntityId: input.canonicalEntityId,
      aliasIds: [...input.aliasIds],
      priorEntities: [...input.priorEntities],
      evidenceSnapshot: [...input.evidenceSnapshot],
      mergedAt: input.at,
      reversedAt: null,
    });
    return Promise.resolve(ok(undefined));
  }

  ledger(tx: Tx, ledgerId: string): Promise<Result<MergeLedgerRow | null>> {
    void tx;
    return Promise.resolve(ok(this.ledgerRows.get(ledgerId) ?? null));
  }

  restore(tx: Tx, row: MergeLedgerRow, at: Iso8601): Promise<Result<void>> {
    void tx;
    const entityByAlias = new Map<string, string>();
    for (const prior of row.priorEntities) {
      entityByAlias.set(prior.aliasId, prior.entityId);
    }
    this.rows = this.rows.map((existing) => {
      const entityId = entityByAlias.get(existing.aliasId);
      return entityId === undefined ? existing : { ...existing, entityId };
    });
    this.ledgerRows.set(row.id, { ...row, reversedAt: at });
    return Promise.resolve(ok(undefined));
  }
}

type QueuedJob = {
  -readonly [K in keyof IngestJob]: IngestJob[K];
} & { nextAt: Iso8601; state: 'queued' | 'done' | 'dead' };

export type DeadLetterRow = {
  readonly id: string;
  readonly jobId: string;
  readonly stage: string;
  readonly error: ErrorCode;
  readonly payloadRef: string;
  readonly at: Iso8601;
};

export class InMemoryIngestQueue implements IngestQueue {
  readonly jobs: QueuedJob[] = [];
  readonly deadLetters: DeadLetterRow[] = [];
  readonly attemptsRecorded: {
    jobId: string;
    attempt: number;
    error: ErrorCode;
    nextAt: Iso8601;
  }[] = [];

  nextSeq(tx: Tx, workspaceId: string, originKey: string): Promise<Result<number>> {
    void tx;
    const seqs = this.jobs
      .filter((job) => job.workspaceId === workspaceId && job.originKey === originKey)
      .map((job) => job.seq);
    return Promise.resolve(ok(seqs.length === 0 ? 1 : Math.max(...seqs) + 1));
  }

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
  ): Promise<Result<void>> {
    void tx;
    this.jobs.push({
      ...job,
      attempts: 0,
      nextAt: '1970-01-01T00:00:00.000Z',
      state: 'queued',
    });
    return Promise.resolve(ok(undefined));
  }

  claimNext(
    tx: Tx,
    input: { workspaceId: string; now: Iso8601; maxBackfill: number },
  ): Promise<Result<readonly IngestJob[]>> {
    void tx;
    const due = this.jobs.filter(
      (job) =>
        job.workspaceId === input.workspaceId &&
        job.state === 'queued' &&
        Date.parse(job.nextAt) <= Date.parse(input.now),
    );
    const headOfOrigin = (job: QueuedJob): boolean =>
      !this.jobs.some(
        (other) =>
          other.state === 'queued' &&
          other.originKey === job.originKey &&
          other.workspaceId === job.workspaceId &&
          other.seq < job.seq &&
          Date.parse(other.nextAt) > Date.parse(input.now),
      );
    const ordered = due.filter(headOfOrigin).sort((a, b) => a.seq - b.seq);
    const live = ordered.filter((job) => job.lane === 'live');
    const picked =
      live.length > 0
        ? live
        : ordered.filter((job) => job.lane === 'backfill').slice(0, input.maxBackfill);
    return Promise.resolve(
      ok(
        picked.map((job) => ({
          id: job.id,
          workspaceId: job.workspaceId,
          lane: job.lane,
          originKey: job.originKey,
          sourceId: job.sourceId,
          seq: job.seq,
          attempts: job.attempts,
        })),
      ),
    );
  }

  private find(jobId: string): QueuedJob | undefined {
    return this.jobs.find((job) => job.id === jobId);
  }

  recordAttempt(
    tx: Tx,
    input: { jobId: string; attempt: number; error: ErrorCode; nextAt: Iso8601 },
  ): Promise<Result<void>> {
    void tx;
    const job = this.find(input.jobId);
    if (job === undefined) {
      return Promise.resolve(err(appError('not_found', 'the job does not exist')));
    }
    job.attempts = input.attempt;
    job.nextAt = input.nextAt;
    this.attemptsRecorded.push({ ...input });
    return Promise.resolve(ok(undefined));
  }

  deadLetter(
    tx: Tx,
    input: { jobId: string; stage: string; error: ErrorCode; payloadRef: string; at: Iso8601 },
  ): Promise<Result<void>> {
    void tx;
    const job = this.find(input.jobId);
    if (job === undefined) {
      return Promise.resolve(err(appError('not_found', 'the job does not exist')));
    }
    job.state = 'dead';
    job.attempts += 1;
    this.deadLetters.push({ id: `dlq-${String(this.deadLetters.length + 1)}`, ...input });
    return Promise.resolve(ok(undefined));
  }

  replay(tx: Tx, dlqIds: readonly string[]): Promise<Result<number>> {
    void tx;
    let requeued = 0;
    for (const id of dlqIds) {
      const row = this.deadLetters.find((entry) => entry.id === id);
      const job = row === undefined ? undefined : this.find(row.jobId);
      if (job !== undefined && job.state === 'dead') {
        job.state = 'queued';
        job.attempts = 0;
        job.nextAt = '1970-01-01T00:00:00.000Z';
        requeued += 1;
      }
    }
    return Promise.resolve(ok(requeued));
  }

  complete(tx: Tx, jobId: string): Promise<Result<void>> {
    void tx;
    const job = this.find(jobId);
    if (job === undefined) {
      return Promise.resolve(err(appError('not_found', 'the job does not exist')));
    }
    job.state = 'done';
    return Promise.resolve(ok(undefined));
  }
}

export class FakeSourceIngestor implements SourceIngestor {
  readonly ingested: string[] = [];
  readonly stored: { sourceId: string; vectors: number; modelVersion: string }[] = [];
  chunkCounts = new Map<string, number>();
  failures = new Map<string, ErrorCode>();

  ingest(
    ctx: UseCaseContext,
    sourceId: string,
  ): Promise<Result<{ readonly chunks: readonly string[] }>> {
    void ctx;
    this.ingested.push(sourceId);
    const failure = this.failures.get(sourceId);
    if (failure !== undefined) {
      return Promise.resolve(err(appError(failure, 'ingest failed')));
    }
    const count = this.chunkCounts.get(sourceId) ?? 1;
    return Promise.resolve(
      ok({
        chunks: Array.from({ length: count }, (_, index) => `${sourceId} chunk ${String(index)}`),
      }),
    );
  }

  storeEmbeddings(
    ctx: UseCaseContext,
    input: { sourceId: string; vectors: readonly Float32Array[]; modelVersion: string },
  ): Promise<Result<void>> {
    void ctx;
    this.stored.push({
      sourceId: input.sourceId,
      vectors: input.vectors.length,
      modelVersion: input.modelVersion,
    });
    return Promise.resolve(ok(undefined));
  }
}

export class FakeEmbedBatcher implements EmbedBatcher {
  readonly batchSizes: number[] = [];
  readonly profiles: string[] = [];

  embed(input: {
    texts: readonly string[];
    modelProfile: string;
  }): Promise<Result<{ vectors: readonly Float32Array[]; modelVersion: string }>> {
    this.batchSizes.push(input.texts.length);
    this.profiles.push(input.modelProfile);
    return Promise.resolve(
      ok({
        vectors: input.texts.map(() => new Float32Array([0.5])),
        modelVersion: 'embed-v1',
      }),
    );
  }
}

export class InMemoryVectorIndexRegistry implements VectorIndexRegistry {
  readonly rows = new Map<string, IndexRegistryRow>();
  readonly retiredOrder: string[] = [];
  alias: string | null = null;

  seedActive(id: string, workspaceId: string, modelProfile = 'embedding-a'): void {
    this.rows.set(id, { id, workspaceId, modelProfile, storage: 'float32', status: 'active' });
    this.alias = id;
  }

  active(tx: Tx, workspaceId: string): Promise<Result<IndexRegistryRow | null>> {
    void tx;
    const row = this.alias === null ? undefined : this.rows.get(this.alias);
    return Promise.resolve(ok(row?.workspaceId === workspaceId ? row : null));
  }

  latestRetired(tx: Tx, workspaceId: string): Promise<Result<IndexRegistryRow | null>> {
    void tx;
    const id = [...this.retiredOrder].reverse().find((candidate) => {
      const row = this.rows.get(candidate);
      return row?.workspaceId === workspaceId && row.status === 'retired';
    });
    return Promise.resolve(ok(id === undefined ? null : (this.rows.get(id) ?? null)));
  }

  createShadow(
    tx: Tx,
    row: { id: string; workspaceId: string; modelProfile: string; storage: IndexStorage },
  ): Promise<Result<void>> {
    void tx;
    this.rows.set(row.id, { ...row, status: 'building_shadow' });
    return Promise.resolve(ok(undefined));
  }

  setStatus(tx: Tx, id: string, status: IndexStatus): Promise<Result<void>> {
    void tx;
    const row = this.rows.get(id);
    if (row === undefined) {
      return Promise.resolve(err(appError('not_found', 'the index does not exist')));
    }
    this.rows.set(id, { ...row, status });
    if (status === 'retired') {
      this.retiredOrder.push(id);
    }
    return Promise.resolve(ok(undefined));
  }

  swap(
    tx: Tx,
    input: { workspaceId: string; promoteId: string; retireId: string | null },
  ): Promise<Result<void>> {
    void tx;
    if (!this.rows.has(input.promoteId)) {
      return Promise.resolve(err(appError('not_found', 'the index does not exist')));
    }
    this.alias = input.promoteId;
    return Promise.resolve(ok(undefined));
  }
}

export class FakeShadowIndexBuilder implements ShadowIndexBuilder {
  readonly built: string[] = [];

  build(input: {
    indexId: string;
    modelProfile: string;
    signal?: AbortSignal;
  }): Promise<Result<{ chunks: number }>> {
    this.built.push(input.indexId);
    return Promise.resolve(ok({ chunks: 10 }));
  }
}

export class FakeRetrievalEvalGate implements RetrievalEvalGate {
  verdict = { recallAt10Delta: 0.02, ndcgDelta: 0.01, passed: true };
  readonly comparisons: { baselineIndexId: string | null; candidateIndexId: string }[] = [];

  compare(input: {
    baselineIndexId: string | null;
    candidateIndexId: string;
  }): Promise<Result<{ recallAt10Delta: number; ndcgDelta: number; passed: boolean }>> {
    this.comparisons.push({ ...input });
    return Promise.resolve(ok(this.verdict));
  }
}

/** Stands in for the validated pipeline's derived staging and records every proposal. */
export class RecordingDerivedPipeline implements Pick<
  ValidatedProposalPipeline,
  'stageDerivedInTx'
> {
  readonly staged: { readonly proposal: ProposalV2; readonly originKey: string }[] = [];

  stageDerivedInTx(
    tx: Tx,
    ctx: UseCaseContext,
    input: { readonly proposal: ProposalV2; readonly originKey: string },
  ): Promise<Result<DerivedOutcome>> {
    void tx;
    void ctx;
    this.staged.push(input);
    return Promise.resolve(ok({ status: 'staged', proposalId: input.proposal.id }));
  }
}
