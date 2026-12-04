// SPDX-License-Identifier: Apache-2.0
// In-memory ports for hardened ingestion, contests and source events, plus a harness that wires
// the ingestion, contest, source-event and purge services over one set of stores.

import type { AppDeps, Tx, UnitOfWork, UseCaseContext } from '@ambrosio/app-kit';
import {
  structureCounts,
  type Candidate,
  type Classification,
  type KnowledgeUnit,
  type Neighbour,
  type StructureCounts,
} from '@ambrosio/domain-knowledge';
import {
  PAYLOAD_HASH_PREFIX,
  appError,
  err,
  ok,
  sha256Hex,
  toIso,
  type AppError,
  type Clock,
  type Iso8601,
  type Page,
  type Result,
} from '@ambrosio/kernel';

import type { UnitFlavourV2 } from '@ambrosio/schemas';

import { ContestService } from '../contest-service';
import { IngestService, UNTRUSTED_TAG } from '../hardened-ingestion-service';
import type {
  ContestObservation,
  PendingContestRepository,
  PendingContestRow,
  RecordObservationResult,
} from '../ports/contests';
import type {
  ClassificationScanner,
  ContestRegistrar,
  ConvertedMarkdownStore,
  DigestAlertSink,
  DocumentConverter,
  EvalTuningSink,
  ExtractionCache,
  ExtractionCacheKey,
  ExtractionJob,
  IngestCheckpoint,
  IngestDedupeLookup,
  IngestProposalReader,
  IngestProposalRow,
  IngestSourceRepository,
  ModelJobs,
  NeighbourUnit,
  PoolUnitOfWork,
  ProbeRetrievalPort,
  RegisterChallengerInput,
  ScanClassification,
  SourceSnapshotV2,
  SourceStore,
} from '../ports/ingest';
import type {
  BackupLister,
  DreamDirtySet,
  EvidenceRepository,
  PrivacyPurgePort,
  RetractionCascadePort,
  SourceEventRepository,
  SourceFileEraser,
  SupportEvidenceRow,
  UnitStatePort,
} from '../ports/source-events';
import { PrivacyPurgeService, SourceEventService } from '../source-event-service';
import { runOrRollback } from '../tx-abort';
import type { ProposalValidatorContext } from '../validated-proposal-pipeline';
import { SnapshotUnitOfWork, TEST_WORKSPACE_ID } from './accept-fakes';
import { buildKnowledgeHarness, FAKE_RULE_FLAVOUR, type KnowledgeHarness } from './changeset-fakes';
import {
  paginateUnits,
  type BrainState,
  type InMemoryProposalRepository,
  type Snapshotable,
} from './knowledge-fakes';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sorted(values: Iterable<string>): string[] {
  return [...new Set(values)].sort();
}

function baseMediaType(mediaType: string): string {
  const separator = mediaType.indexOf(';');
  return (separator === -1 ? mediaType : mediaType.slice(0, separator)).trim().toLowerCase();
}

/** Records the order of unit-of-work boundaries and port calls, so a test can assert it. */
export class OperationLog {
  readonly entries: string[] = [];

  record(entry: string): void {
    this.entries.push(entry);
  }

  /** Index of the first entry that starts with the prefix at or after `from`; -1 when absent. */
  indexOf(prefix: string, from = 0): number {
    for (let index = from; index < this.entries.length; index += 1) {
      if (this.entries[index]?.startsWith(prefix) === true) {
        return index;
      }
    }
    return -1;
  }

  count(prefix: string): number {
    return this.entries.filter((entry) => entry.startsWith(prefix)).length;
  }
}

/** The review-pool unit of work: it rolls the stores back on a throw and logs begin, commit and rollback. */
export class LoggedUnitOfWork implements UnitOfWork {
  private readonly inner: SnapshotUnitOfWork;
  private readonly log: OperationLog;

  constructor(stores: readonly Snapshotable[], log: OperationLog) {
    this.inner = new SnapshotUnitOfWork(stores);
    this.log = log;
  }

  get commits(): number {
    return this.inner.commits;
  }

  get rollbacks(): number {
    return this.inner.rollbacks;
  }

  async run<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    this.log.record('begin');
    try {
      const value = await this.inner.run(fn);
      this.log.record('commit');
      return value;
    } catch (error) {
      this.log.record('rollback');
      throw error;
    }
  }

  read<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.inner.read(fn);
  }
}

/** One short transaction on a named pool; a failed result rolls the registered stores back. */
export class FakePoolUnitOfWork<
  P extends 'ingest' | 'review' | 'privacy',
> implements PoolUnitOfWork<P> {
  readonly pool: P;
  private readonly inner: SnapshotUnitOfWork;

  constructor(pool: P, stores: readonly Snapshotable[]) {
    this.pool = pool;
    this.inner = new SnapshotUnitOfWork(stores);
  }

  get commits(): number {
    return this.inner.commits;
  }

  get rollbacks(): number {
    return this.inner.rollbacks;
  }

  run<T>(fn: (tx: Tx) => Promise<Result<T>>): Promise<Result<T>> {
    return runOrRollback(this.inner, fn);
  }
}

export type SnapshotOverrides = Partial<SourceSnapshotV2>;

/** A snapshot row as ingestion writes it; every field can be overridden. */
export function buildSourceSnapshot(
  id: string,
  overrides: SnapshotOverrides = {},
): SourceSnapshotV2 {
  const content = overrides.title ?? `content of ${id}`;
  return {
    id,
    workspaceId: TEST_WORKSPACE_ID,
    kind: 'note',
    uri: null,
    title: null,
    contentHash: `${PAYLOAD_HASH_PREFIX}${sha256Hex(content)}`,
    origin: 'human',
    classification: 'internal',
    capturedAt: '2026-01-01T00:00:00.000Z',
    capturedBy: 'jane.doe',
    originKey: `src:${sha256Hex(id).slice(0, 16)}`,
    authorityClass: 'document',
    ingestKind: 'document',
    ...overrides,
  };
}

type StoredSource = { readonly snapshot: SourceSnapshotV2; readonly bytes: Uint8Array };

/** Source rows keyed by workspace and content hash; a new row also appears in the review pool's view. */
export class InMemorySourceStore implements SourceStore, Snapshotable {
  private rows = new Map<string, StoredSource>();
  private readonly state: BrainState;

  constructor(state: BrainState) {
    this.state = state;
  }

  snapshot(): () => void {
    const copy = new Map(this.rows);
    return () => {
      this.rows = new Map(copy);
    };
  }

  put(
    tx: Tx,
    snapshot: SourceSnapshotV2,
    bytes: Uint8Array,
  ): Promise<Result<{ sourceId: string; existing: boolean }>> {
    void tx;
    const existing = this.findByContent(snapshot.workspaceId, snapshot.contentHash);
    if (existing !== null) {
      return Promise.resolve(ok({ sourceId: existing.id, existing: true }));
    }
    this.seed(snapshot, bytes);
    return Promise.resolve(ok({ sourceId: snapshot.id, existing: false }));
  }

  get(tx: Tx, sourceId: string): Promise<Result<SourceSnapshotV2 | null>> {
    void tx;
    return Promise.resolve(ok(this.rows.get(sourceId)?.snapshot ?? null));
  }

  /** Inserts a row directly, as a fixture; the review pool sees it with the snapshot's classification. */
  seed(snapshot: SourceSnapshotV2, bytes: Uint8Array = new Uint8Array()): void {
    this.rows.set(snapshot.id, { snapshot, bytes: new Uint8Array(bytes) });
    this.state.seedSource({
      id: snapshot.id,
      sourceKey: snapshot.contentHash,
      classification: snapshot.classification,
      synthetic: snapshot.authorityClass === 'synthetic',
    });
  }

  findByContent(workspaceId: string, contentHash: string): SourceSnapshotV2 | null {
    for (const row of this.rows.values()) {
      if (row.snapshot.workspaceId === workspaceId && row.snapshot.contentHash === contentHash) {
        return row.snapshot;
      }
    }
    return null;
  }

  all(): readonly SourceSnapshotV2[] {
    return [...this.rows.values()].map((row) => row.snapshot);
  }

  has(sourceId: string): boolean {
    return this.rows.has(sourceId);
  }

  bytesOf(sourceId: string): Uint8Array | null {
    return this.rows.get(sourceId)?.bytes ?? null;
  }

  remove(sourceId: string): boolean {
    this.state.sources.delete(sourceId);
    return this.rows.delete(sourceId);
  }
}

/** Converted Markdown files by source id; files live outside any transaction. */
export class InMemoryConvertedMarkdown implements ConvertedMarkdownStore {
  private files = new Map<string, string>();
  readonly writes: { readonly sourceId: string; readonly markdown: string }[] = [];

  put(sourceId: string, markdown: string): Promise<Result<{ sha256: string }>> {
    this.files.set(sourceId, markdown);
    this.writes.push({ sourceId, markdown });
    return Promise.resolve(ok({ sha256: `${PAYLOAD_HASH_PREFIX}${sha256Hex(markdown)}` }));
  }

  get(sourceId: string): Promise<Result<string | null>> {
    return Promise.resolve(ok(this.files.get(sourceId) ?? null));
  }

  /** Replaces a stored file without updating any recorded hash, as a corrupted or edited file would be. */
  overwrite(sourceId: string, markdown: string): void {
    this.files.set(sourceId, markdown);
  }

  has(sourceId: string): boolean {
    return this.files.has(sourceId);
  }

  erase(sourceId: string): void {
    this.files.delete(sourceId);
  }
}

type CheckpointRow = {
  readonly id: string;
  readonly workspaceId: string;
  readonly kind: string;
  readonly blobHash: string;
  readonly classification: Classification;
  readonly convertedMdHash: string | null;
  readonly extractionDoneAt: Iso8601 | null;
};

/** Ingest checkpoints, unique per workspace and blob hash, joined to the source rows by content hash. */
export class InMemoryIngestSources implements IngestSourceRepository, Snapshotable {
  private rows = new Map<string, CheckpointRow>();
  private counter = 0;
  private readonly sources: InMemorySourceStore;

  constructor(sources: InMemorySourceStore) {
    this.sources = sources;
  }

  snapshot(): () => void {
    const copy = new Map(this.rows);
    const counter = this.counter;
    return () => {
      this.rows = new Map(copy);
      this.counter = counter;
    };
  }

  private static keyOf(workspaceId: string, blobHash: string): string {
    return `${workspaceId}\u0000${blobHash}`;
  }

  upsertCheckpoint(
    tx: Tx,
    row: {
      readonly workspaceId: string;
      readonly kind: string;
      readonly blobHash: string;
      readonly classification: Classification;
      readonly convertedMdHash: string | null;
    },
  ): Promise<Result<IngestCheckpoint>> {
    void tx;
    const key = InMemoryIngestSources.keyOf(row.workspaceId, row.blobHash);
    const current = this.rows.get(key);
    let next: CheckpointRow;
    if (current === undefined) {
      this.counter += 1;
      next = {
        id: `ingest-${String(this.counter).padStart(4, '0')}`,
        workspaceId: row.workspaceId,
        kind: row.kind,
        blobHash: row.blobHash,
        classification: row.classification,
        convertedMdHash: row.convertedMdHash,
        extractionDoneAt: null,
      };
    } else {
      next = {
        ...current,
        convertedMdHash: row.convertedMdHash ?? current.convertedMdHash,
      };
    }
    this.rows.set(key, next);
    return Promise.resolve(
      ok({
        id: next.id,
        convertedMdHash: next.convertedMdHash,
        extractionDoneAt: next.extractionDoneAt,
      }),
    );
  }

  markExtractionDone(tx: Tx, id: string, at: Iso8601): Promise<Result<void>> {
    void tx;
    for (const [key, row] of this.rows) {
      if (row.id === id && row.extractionDoneAt === null) {
        this.rows.set(key, { ...row, extractionDoneAt: at });
      }
    }
    return Promise.resolve(ok(undefined));
  }

  listUnfinished(
    tx: Tx,
    limit: number,
  ): Promise<Result<readonly { readonly sourceId: string; readonly ingestId: string }[]>> {
    void tx;
    const found: { sourceId: string; ingestId: string }[] = [];
    for (const row of this.rows.values()) {
      if (row.extractionDoneAt !== null || row.convertedMdHash === null) {
        continue;
      }
      const source = this.sources.findByContent(row.workspaceId, row.blobHash);
      if (source !== null) {
        found.push({ sourceId: source.id, ingestId: row.id });
      }
    }
    return Promise.resolve(ok(found.slice(0, limit)));
  }

  priorSnapshotFor(
    tx: Tx,
    key: {
      readonly workspaceId: string;
      readonly kind: string;
      readonly originKey: string;
      readonly excludeSourceId: string;
    },
  ): Promise<Result<{ readonly sourceId: string; readonly convertedMdHash: string } | null>> {
    void tx;
    let best: { snapshot: SourceSnapshotV2; hash: string } | null = null;
    for (const snapshot of this.sources.all()) {
      if (
        snapshot.workspaceId !== key.workspaceId ||
        snapshot.ingestKind !== key.kind ||
        snapshot.originKey !== key.originKey ||
        snapshot.id === key.excludeSourceId
      ) {
        continue;
      }
      const row = this.rows.get(
        InMemoryIngestSources.keyOf(snapshot.workspaceId, snapshot.contentHash),
      );
      if (row === undefined || row.convertedMdHash === null) {
        continue;
      }
      if (best === null || snapshot.capturedAt >= best.snapshot.capturedAt) {
        best = { snapshot, hash: row.convertedMdHash };
      }
    }
    return Promise.resolve(
      ok(best === null ? null : { sourceId: best.snapshot.id, convertedMdHash: best.hash }),
    );
  }

  checkpointOf(workspaceId: string, blobHash: string): IngestCheckpoint | null {
    const row = this.rows.get(InMemoryIngestSources.keyOf(workspaceId, blobHash));
    return row === undefined
      ? null
      : {
          id: row.id,
          convertedMdHash: row.convertedMdHash,
          extractionDoneAt: row.extractionDoneAt,
        };
  }
}

/** Reads the proposal rows whose evidence cites a source, in creation order. */
export class InMemoryIngestProposals implements IngestProposalReader {
  private readonly proposals: InMemoryProposalRepository;

  constructor(proposals: InMemoryProposalRepository) {
    this.proposals = proposals;
  }

  listBySource(
    tx: Tx,
    sourceId: string,
    page: { readonly cursor?: string; readonly limit: number },
  ): Promise<Result<Page<IngestProposalRow>>> {
    void tx;
    const rows = this.proposals
      .all()
      .filter((stored) => {
        const payload = isRecord(stored.payload) ? stored.payload : {};
        const cited = Array.isArray(payload['evidence']) ? payload['evidence'] : [];
        return (
          stored.evidence.some((item) => item.sourceId === sourceId) ||
          cited.some((item) => isRecord(item) && item['sourceId'] === sourceId)
        );
      })
      .sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : 0))
      .map((stored) => {
        const payload = isRecord(stored.payload) ? stored.payload : {};
        const refs = payload['expectedUnitRefs'];
        const row: IngestProposalRow = {
          proposalId: stored.id,
          kind: stored.kind,
          status: stored.status,
          statement: typeof payload['statement'] === 'string' ? payload['statement'] : '',
          unitKey: stored.targetRef,
          segmentSeq: typeof payload['segmentSeq'] === 'number' ? payload['segmentSeq'] : 0,
          probeOfSource: typeof payload['probeOfSource'] === 'string',
          expectedUnitRefs: Array.isArray(refs)
            ? refs.filter((ref): ref is string => typeof ref === 'string')
            : [],
        };
        return { row, key: stored.id };
      });
    const paged = paginateUnits(rows, page.limit, page.cursor);
    if (!paged.ok) {
      return Promise.resolve(paged);
    }
    return Promise.resolve(
      ok({
        items: paged.value.items.map((entry) => entry.row),
        nextCursor: paged.value.nextCursor,
      }),
    );
  }
}

/** Scanner double: `internal` unless a handler decides otherwise. */
export class FakeClassificationScanner implements ClassificationScanner {
  readonly calls: { readonly mediaType: string; readonly length: number }[] = [];
  handler:
    | ((input: { readonly bytes: Uint8Array; readonly mediaType: string }) => ScanClassification)
    | null = null;

  scan(input: {
    readonly bytes: Uint8Array;
    readonly mediaType: string;
  }): Promise<
    Result<{ readonly classification: ScanClassification; readonly findings: readonly string[] }>
  > {
    this.calls.push({ mediaType: input.mediaType, length: input.bytes.length });
    const classification = this.handler === null ? 'internal' : this.handler(input);
    return Promise.resolve(ok({ classification, findings: [] }));
  }
}

/**
 * Converter double: Markdown and plain text pass through unchanged, anything else is
 * `unsupported`; a handler overrides the result, for example to model a lossy conversion.
 */
export class FakeDocumentConverter implements DocumentConverter {
  readonly calls: { readonly mediaType: string }[] = [];
  handler:
    | ((input: {
        readonly bytes: Uint8Array;
        readonly mediaType: string;
      }) => Result<{ readonly markdown: string; readonly rawStructure: StructureCounts }>)
    | null = null;

  convert(input: {
    readonly bytes: Uint8Array;
    readonly mediaType: string;
  }): Promise<Result<{ readonly markdown: string; readonly rawStructure: StructureCounts }>> {
    this.calls.push({ mediaType: input.mediaType });
    if (this.handler !== null) {
      return Promise.resolve(this.handler(input));
    }
    const type = baseMediaType(input.mediaType);
    if (type === 'text/markdown' || type === 'text/plain') {
      const markdown = new TextDecoder('utf-8').decode(input.bytes);
      return Promise.resolve(ok({ markdown, rawStructure: structureCounts(markdown, 'markdown') }));
    }
    return Promise.resolve(err(appError('unsupported', `media type ${type} cannot be converted`)));
  }
}

/** The text between the fence markers of an extraction prompt, or an empty string without a fence. */
export function fencedBodyOf(prompt: string): string {
  const pattern = new RegExp(
    `<${UNTRUSTED_TAG} nonce="([^"]+)">\\n([\\s\\S]*)\\n</${UNTRUSTED_TAG} nonce="\\1">`,
  );
  return pattern.exec(prompt)?.[2] ?? '';
}

/** One extractable statement: the quote must appear in the segment for the candidate to keep its span. */
export type ExtractedFact = {
  readonly quote: string;
  readonly key: string;
  readonly statement?: string;
  readonly flavour?: string;
  readonly dok?: 1 | 2 | 3 | 4;
  readonly body?: Readonly<Record<string, unknown>>;
  readonly rationale?: string;
};

/** The raw candidate object a model returns for a fact. */
export function extractedCandidate(fact: ExtractedFact): Record<string, unknown> {
  const statement = fact.statement ?? fact.quote;
  return {
    flavour: fact.flavour ?? 'business-rule',
    key: fact.key,
    statement,
    body: fact.body ?? { rule: statement },
    dok: fact.dok ?? 1,
    ...(fact.rationale !== undefined ? { rationale: fact.rationale } : {}),
    evidence: [{ quote: fact.quote }],
  };
}

type ModelResponse = Result<{ readonly candidates: readonly unknown[] }>;

/** Extraction model double that records every call and can delay or fail them. */
export class FakeModelJobs implements ModelJobs {
  readonly calls: ExtractionJob[] = [];
  inFlight = 0;
  peakInFlight = 0;
  responder: (job: ExtractionJob, index: number) => ModelResponse | Promise<ModelResponse> = () =>
    ok({ candidates: [] });
  /** Event-loop turns the call waits before it answers, to shuffle completion order. */
  latencyTicks: ((job: ExtractionJob, index: number) => number) | null = null;

  /** Answers every call with the facts whose quote appears in the fenced text. */
  respondWith(facts: readonly ExtractedFact[]): void {
    this.responder = (job) => {
      const body = fencedBodyOf(job.prompt);
      return ok({
        candidates: facts.filter((fact) => body.includes(fact.quote)).map(extractedCandidate),
      });
    };
  }

  async run(input: ExtractionJob): Promise<ModelResponse> {
    const index = this.calls.length;
    this.calls.push(input);
    this.inFlight += 1;
    this.peakInFlight = Math.max(this.peakInFlight, this.inFlight);
    try {
      const ticks = this.latencyTicks === null ? 0 : this.latencyTicks(input, index);
      for (let turn = 0; turn < ticks; turn += 1) {
        await new Promise<void>((resolve) => {
          setImmediate(resolve);
        });
      }
      return await this.responder(input, index);
    } finally {
      this.inFlight -= 1;
    }
  }
}

/** Extraction cache with first-writer-wins inserts. */
export class InMemoryExtractionCache implements ExtractionCache, Snapshotable {
  private entries = new Map<string, readonly unknown[]>();

  snapshot(): () => void {
    const copy = new Map(this.entries);
    return () => {
      this.entries = new Map(copy);
    };
  }

  private static keyOf(key: ExtractionCacheKey): string {
    return [key.chunkSha256, key.extractorProfile, key.schemaVersion].join('\u0000');
  }

  get(tx: Tx, key: ExtractionCacheKey): Promise<Result<readonly unknown[] | null>> {
    void tx;
    return Promise.resolve(ok(this.entries.get(InMemoryExtractionCache.keyOf(key)) ?? null));
  }

  put(tx: Tx, key: ExtractionCacheKey, candidates: readonly unknown[]): Promise<Result<void>> {
    void tx;
    const id = InMemoryExtractionCache.keyOf(key);
    if (!this.entries.has(id)) {
      this.entries.set(id, [...candidates]);
    }
    return Promise.resolve(ok(undefined));
  }

  get size(): number {
    return this.entries.size;
  }
}

/** Neighbour lookup double: no neighbours unless a handler supplies them. */
export class FakeDedupeLookup implements IngestDedupeLookup {
  readonly calls: { readonly key: string; readonly statement: string }[] = [];
  handler:
    | ((candidate: {
        readonly key: string;
        readonly statement: string;
        readonly anchors: readonly string[];
      }) => readonly NeighbourUnit[])
    | null = null;

  neighbours(
    tx: Tx,
    candidate: {
      readonly key: string;
      readonly statement: string;
      readonly anchors: readonly string[];
    },
  ): Promise<Result<readonly NeighbourUnit[]>> {
    void tx;
    this.calls.push({ key: candidate.key, statement: candidate.statement });
    return Promise.resolve(ok(this.handler === null ? [] : this.handler(candidate)));
  }
}

export type RecordedAlert = {
  readonly kind: 'source.conversion_failed' | 'ingest.skipped_step';
  readonly sourceId?: string;
  readonly detail: string;
};

export class RecordingAlertSink implements DigestAlertSink, Snapshotable {
  readonly alerts: RecordedAlert[] = [];

  snapshot(): () => void {
    const length = this.alerts.length;
    return () => {
      this.alerts.splice(length);
    };
  }

  record(tx: Tx, alert: RecordedAlert): Promise<Result<void>> {
    void tx;
    this.alerts.push(alert);
    return Promise.resolve(ok(undefined));
  }
}

/** Retrieval double for probes: every question is unanswered unless a handler says otherwise. */
export class FakeProbeRetrieval implements ProbeRetrievalPort {
  readonly questions: string[] = [];
  handler: ((question: string) => { answered: boolean; unitRefs: readonly string[] }) | null = null;

  answer(
    ctx: UseCaseContext,
    question: string,
  ): Promise<Result<{ readonly answered: boolean; readonly unitRefs: readonly string[] }>> {
    void ctx;
    this.questions.push(question);
    return Promise.resolve(
      ok(this.handler === null ? { answered: false, unitRefs: [] } : this.handler(question)),
    );
  }
}

export type TuningProbe = {
  readonly proposalId: string;
  readonly question: string;
  readonly sourceId: string;
  readonly expectedUnitRefs: readonly string[];
};

export class RecordingEvalTuning implements EvalTuningSink {
  readonly probes: TuningProbe[] = [];

  addConfirmedProbe(
    ctx: UseCaseContext,
    probe: TuningProbe,
  ): Promise<Result<{ readonly added: boolean }>> {
    void ctx;
    if (this.probes.some((known) => known.proposalId === probe.proposalId)) {
      return Promise.resolve(ok({ added: false }));
    }
    this.probes.push(probe);
    return Promise.resolve(ok({ added: true }));
  }
}

/** Forwards to a contest registrar and fails the next `failures` calls before it commits anything. */
export class DelegatingContestRegistrar implements ContestRegistrar {
  delegate: ContestRegistrar | null = null;
  failures = 0;
  readonly calls: RegisterChallengerInput[] = [];

  registerChallenger(
    ctx: UseCaseContext,
    input: RegisterChallengerInput,
  ): Promise<Result<{ readonly state: 'pending' | 'opened'; readonly contestId: string }>> {
    this.calls.push(input);
    if (this.failures > 0) {
      this.failures -= 1;
      return Promise.resolve(err(appError('unavailable', 'the review pool is not reachable')));
    }
    if (this.delegate === null) {
      return Promise.resolve(err(appError('invariant_violated', 'no contest registrar is wired')));
    }
    return this.delegate.registerChallenger(ctx, input);
  }
}

type MutableContestRow = {
  readonly id: string;
  readonly unitId: string;
  readonly challengerProposalId: string;
  readonly assertionHash: string;
  readonly status: PendingContestRow['status'];
  readonly observations: readonly ContestObservation[];
  readonly createdAt: Iso8601;
  readonly openedAt: Iso8601 | null;
  readonly lastRecheckAt: Iso8601 | null;
  readonly resolutionChangesetId: string | null;
};

function toContestRow(row: MutableContestRow): PendingContestRow {
  return {
    id: row.id,
    unitId: row.unitId,
    challengerProposalId: row.challengerProposalId,
    assertionHash: row.assertionHash,
    status: row.status,
    observations: row.observations,
    openedAt: row.openedAt,
    lastRecheckAt: row.lastRecheckAt,
    resolutionChangesetId: row.resolutionChangesetId,
  };
}

/** Pending contests, with the owed challengers read from the open `CONTEST` proposals. */
export class InMemoryPendingContests implements PendingContestRepository, Snapshotable {
  private rows = new Map<string, MutableContestRow>();
  private counter = 0;
  private readonly proposals: InMemoryProposalRepository;
  private readonly clock: Clock;

  constructor(proposals: InMemoryProposalRepository, clock: Clock) {
    this.proposals = proposals;
    this.clock = clock;
  }

  snapshot(): () => void {
    const copy = new Map(this.rows);
    const counter = this.counter;
    return () => {
      this.rows = new Map(copy);
      this.counter = counter;
    };
  }

  all(): readonly PendingContestRow[] {
    return [...this.rows.values()].map(toContestRow);
  }

  recordObservation(
    tx: Tx,
    input: {
      readonly unitId: string;
      readonly challengerProposalId: string;
      readonly observation: ContestObservation;
    },
  ): Promise<Result<RecordObservationResult>> {
    void tx;
    const active = [...this.rows.values()].find(
      (row) => row.unitId === input.unitId && (row.status === 'pending' || row.status === 'open'),
    );
    if (active === undefined) {
      this.counter += 1;
      const created: MutableContestRow = {
        id: `contest-${String(this.counter).padStart(4, '0')}`,
        unitId: input.unitId,
        challengerProposalId: input.challengerProposalId,
        assertionHash: input.observation.assertionHash,
        status: 'pending',
        observations: [input.observation],
        createdAt: toIso(this.clock.now()),
        openedAt: null,
        lastRecheckAt: null,
        resolutionChangesetId: null,
      };
      this.rows.set(created.id, created);
      return Promise.resolve(ok({ row: toContestRow(created), merged: false }));
    }
    if (active.assertionHash !== input.observation.assertionHash) {
      return Promise.resolve(ok({ conflict: 'contest_already_open', rowId: active.id }));
    }
    const present = active.observations.some(
      (known) =>
        known.originKey === input.observation.originKey &&
        known.observedDay === input.observation.observedDay &&
        known.baseSha === input.observation.baseSha,
    );
    if (present) {
      return Promise.resolve(ok({ row: toContestRow(active), merged: false }));
    }
    const merged: MutableContestRow = {
      ...active,
      observations: [...active.observations, input.observation],
    };
    this.rows.set(merged.id, merged);
    return Promise.resolve(ok({ row: toContestRow(merged), merged: true }));
  }

  get(tx: Tx, id: string): Promise<Result<PendingContestRow | null>> {
    void tx;
    const row = this.rows.get(id);
    return Promise.resolve(ok(row === undefined ? null : toContestRow(row)));
  }

  setStatus(
    tx: Tx,
    id: string,
    status: 'open' | 'rejected' | 'resolved',
    at: Iso8601,
  ): Promise<Result<void>> {
    void tx;
    const row = this.rows.get(id);
    if (row === undefined) {
      return Promise.resolve(err(appError('not_found', 'the contest does not exist')));
    }
    const allowed =
      (row.status === 'pending' && (status === 'open' || status === 'rejected')) ||
      (row.status === 'open' && status === 'resolved');
    if (!allowed) {
      return Promise.resolve(
        err(
          appError('conflict', 'the contest is not in the expected state', {
            reason: 'contest_state',
          }),
        ),
      );
    }
    this.rows.set(id, { ...row, status, openedAt: status === 'open' ? at : row.openedAt });
    return Promise.resolve(ok(undefined));
  }

  lockForResolve(
    tx: Tx,
    id: string,
  ): Promise<
    Result<{
      readonly id: string;
      readonly unitId: string;
      readonly challengerProposalIds: readonly string[];
    } | null>
  > {
    void tx;
    const row = this.rows.get(id);
    if (row === undefined || row.status !== 'open') {
      return Promise.resolve(ok(null));
    }
    return Promise.resolve(
      ok({
        id: row.id,
        unitId: row.unitId,
        challengerProposalIds: sorted([
          row.challengerProposalId,
          ...row.observations.map((observation) => observation.proposalId),
        ]),
      }),
    );
  }

  setResolution(tx: Tx, id: string, changesetId: string | null): Promise<Result<void>> {
    void tx;
    const row = this.rows.get(id);
    if (row === undefined) {
      return Promise.resolve(err(appError('not_found', 'the contest does not exist')));
    }
    this.rows.set(id, { ...row, resolutionChangesetId: changesetId });
    return Promise.resolve(ok(undefined));
  }

  resolvedBy(
    tx: Tx,
    changesetId: string,
  ): Promise<Result<readonly { readonly id: string; readonly unitId: string }[]>> {
    void tx;
    return Promise.resolve(
      ok(
        [...this.rows.values()]
          .filter((row) => row.status === 'open' && row.resolutionChangesetId === changesetId)
          .map((row) => ({ id: row.id, unitId: row.unitId })),
      ),
    );
  }

  markRechecked(tx: Tx, id: string, at: Iso8601): Promise<Result<void>> {
    void tx;
    const row = this.rows.get(id);
    if (row !== undefined) {
      this.rows.set(id, { ...row, lastRecheckAt: at });
    }
    return Promise.resolve(ok(undefined));
  }

  listStalePending(
    tx: Tx,
    olderThan: Iso8601,
    limit: number,
  ): Promise<Result<readonly { readonly id: string; readonly unitId: string }[]>> {
    void tx;
    const stale = [...this.rows.values()]
      .filter((row) => row.status === 'pending' && (row.lastRecheckAt ?? row.createdAt) < olderThan)
      .sort((a, b) =>
        (a.lastRecheckAt ?? a.createdAt) < (b.lastRecheckAt ?? b.createdAt) ? -1 : 1,
      )
      .slice(0, limit)
      .map((row) => ({ id: row.id, unitId: row.unitId }));
    return Promise.resolve(ok(stale));
  }

  listOwed(
    tx: Tx,
    limit: number,
  ): Promise<
    Result<
      readonly {
        readonly proposalId: string;
        readonly incumbentUnitId: string;
        readonly observation: ContestObservation;
      }[]
    >
  > {
    void tx;
    const named = new Set<string>();
    for (const row of this.rows.values()) {
      for (const observation of row.observations) {
        named.add(observation.proposalId);
      }
    }
    const owed: {
      proposalId: string;
      incumbentUnitId: string;
      observation: ContestObservation;
    }[] = [];
    for (const stored of this.proposals.all()) {
      if (stored.op !== 'CONTEST' || stored.status !== 'open' || named.has(stored.id)) {
        continue;
      }
      const payload = isRecord(stored.payload) ? stored.payload : {};
      const contest = payload['contest'];
      if (!isRecord(contest)) {
        continue;
      }
      const incumbentUnitId = contest['incumbentUnitId'];
      const originKey = contest['originKey'];
      const observedDay = contest['observedDay'];
      const assertionHash = contest['assertionHash'];
      if (
        typeof incumbentUnitId !== 'string' ||
        typeof originKey !== 'string' ||
        typeof observedDay !== 'string' ||
        typeof assertionHash !== 'string'
      ) {
        continue;
      }
      owed.push({
        proposalId: stored.id,
        incumbentUnitId,
        observation: {
          originKey,
          observedDay,
          baseSha: typeof contest['baseSha'] === 'string' ? contest['baseSha'] : null,
          synthetic: contest['synthetic'] === true,
          proposalId: stored.id,
          assertionHash,
        },
      });
    }
    return Promise.resolve(ok(owed.slice(0, limit)));
  }
}

/** Unit-state writes over the shared brain state; every call is logged in call order. */
export class InMemoryUnitState implements UnitStatePort {
  private readonly state: BrainState;
  private readonly log: OperationLog;

  constructor(state: BrainState, log: OperationLog) {
    this.state = state;
    this.log = log;
  }

  private setConfidence(unitId: string, confidence: KnowledgeUnit['confidence']): void {
    const unit = this.state.units.get(unitId);
    if (unit !== undefined) {
      this.state.units.set(unitId, Object.freeze({ ...unit, confidence }));
    }
  }

  lockUnits(tx: Tx, unitIds: readonly string[]): Promise<Result<void>> {
    void tx;
    this.log.record(`units.lock:${unitIds.join(',')}`);
    return Promise.resolve(ok(undefined));
  }

  clearDisputed(tx: Tx, unitIds: readonly string[]): Promise<Result<void>> {
    void tx;
    this.log.record(`units.clearDisputed:${unitIds.join(',')}`);
    for (const unitId of unitIds) {
      const unit = this.state.units.get(unitId);
      if (unit?.confidence === 'disputed') {
        this.setConfidence(unitId, unit.humanConfirmed ? 'verified' : 'supported');
      }
    }
    return Promise.resolve(ok(undefined));
  }

  markDisputed(tx: Tx, unitIds: readonly string[]): Promise<Result<void>> {
    void tx;
    this.log.record(`units.markDisputed:${unitIds.join(',')}`);
    for (const unitId of unitIds) {
      this.setConfidence(unitId, 'disputed');
    }
    return Promise.resolve(ok(undefined));
  }

  tighten(
    tx: Tx,
    unitIds: readonly string[],
  ): Promise<
    Result<readonly { readonly unitId: string; readonly effectiveClassification: Classification }[]>
  > {
    void tx;
    this.log.record(`units.tighten:${unitIds.join(',')}`);
    const tightened: { unitId: string; effectiveClassification: Classification }[] = [];
    for (const unitId of unitIds) {
      const unit = this.state.units.get(unitId);
      if (unit === undefined) {
        continue;
      }
      this.state.syncEffectiveClassification(unitId);
      tightened.push({
        unitId,
        effectiveClassification: this.state.effective.get(unitId) ?? unit.classification,
      });
    }
    return Promise.resolve(ok(tightened));
  }

  markStale(tx: Tx, unitIds: readonly string[]): Promise<Result<void>> {
    void tx;
    this.log.record(`units.markStale:${unitIds.join(',')}`);
    for (const unitId of unitIds) {
      this.setConfidence(unitId, 'stale');
    }
    return Promise.resolve(ok(undefined));
  }
}

/**
 * Evidence reads and writes over the shared brain state. A unit scheduled with
 * `joinOnNextSourceLock` gains live evidence from another session the moment the source lock is
 * taken; that write survives a rollback of the calling transaction.
 */
export class InMemoryEvidence implements EvidenceRepository {
  private readonly state: BrainState;
  private readonly log: OperationLog;
  private readonly concurrent = new Map<string, Set<string>>();
  private readonly scheduled: string[] = [];

  constructor(state: BrainState, log: OperationLog) {
    this.state = state;
    this.log = log;
  }

  joinOnNextSourceLock(unitId: string): void {
    this.scheduled.push(unitId);
  }

  private liveUnitsOf(sourceId: string): Set<string> {
    const units = new Set<string>(this.concurrent.get(sourceId) ?? []);
    for (const [revisionId, rows] of this.state.evidence) {
      if (rows.some((row) => row.sourceId === sourceId && row.withdrawnAt === null)) {
        const revision = this.state.revisions.get(revisionId);
        if (revision !== undefined) {
          units.add(revision.unitId);
        }
      }
    }
    return units;
  }

  dependentsOf(tx: Tx, sourceId: string): Promise<Result<readonly string[]>> {
    void tx;
    this.log.record(`evidence.dependents:${sourceId}`);
    return Promise.resolve(ok(sorted(this.liveUnitsOf(sourceId))));
  }

  hasLiveEvidence(tx: Tx, sourceId: string): Promise<Result<boolean>> {
    void tx;
    return Promise.resolve(ok(this.liveUnitsOf(sourceId).size > 0));
  }

  relationDependentsOf(tx: Tx, unitIds: readonly string[]): Promise<Result<readonly string[]>> {
    void tx;
    this.log.record(`evidence.relationDependents:${unitIds.join(',')}`);
    const seeds = new Set(unitIds);
    const related = this.state.relations
      .filter(
        (relation) =>
          (relation.relation === 'depends_on' ||
            relation.relation === 'refines' ||
            relation.relation === 'part_of') &&
          seeds.has(relation.toUnitId),
      )
      .map((relation) => relation.fromUnitId);
    return Promise.resolve(ok(sorted(related)));
  }

  lockSourcesExclusive(tx: Tx, sourceIds: readonly string[]): Promise<Result<void>> {
    void tx;
    this.log.record(`sources.lock:${sourceIds.join(',')}`);
    const joiner = this.scheduled.shift();
    if (joiner !== undefined) {
      for (const sourceId of sourceIds) {
        const joined = this.concurrent.get(sourceId) ?? new Set<string>();
        joined.add(joiner);
        this.concurrent.set(sourceId, joined);
      }
    }
    return Promise.resolve(ok(undefined));
  }

  withdrawForSource(tx: Tx, sourceId: string, at: Iso8601): Promise<Result<readonly string[]>> {
    void tx;
    this.log.record(`evidence.withdraw:${sourceId}`);
    const affected = sorted(this.liveUnitsOf(sourceId));
    this.state.withdrawForSource(sourceId, at);
    this.concurrent.delete(sourceId);
    return Promise.resolve(ok(affected));
  }

  supportInputs(tx: Tx, unitId: string): Promise<Result<readonly SupportEvidenceRow[]>> {
    void tx;
    const visible = this.state.visibleRevisionOf(unitId);
    const rows = visible === undefined ? [] : (this.state.evidence.get(visible.id) ?? []);
    return Promise.resolve(
      ok(
        rows.map((row) => ({
          originKey: `origin:${row.sourceId}`,
          authorityClass:
            this.state.sources.get(row.sourceId)?.synthetic === true ? 'synthetic' : 'document',
          flavour: 'decision',
          stance: row.stance,
          withdrawn: row.withdrawnAt !== null,
        })),
      ),
    );
  }
}

export type StoredSourceEvent = {
  readonly id: string;
  readonly sourceId: string | null;
  readonly sourceKey: string;
  readonly kind: string;
  readonly actor: string;
  readonly newClassification: Classification | null;
  readonly reason: string;
  readonly at: Iso8601;
};

/** Source events; a reclassification also changes the classification the review pool sees. */
export class InMemorySourceEvents implements SourceEventRepository, Snapshotable {
  private rows: StoredSourceEvent[] = [];
  private counter = 0;
  private readonly state: BrainState;
  private readonly sources: InMemorySourceStore;
  private readonly log: OperationLog;

  constructor(state: BrainState, sources: InMemorySourceStore, log: OperationLog) {
    this.state = state;
    this.sources = sources;
    this.log = log;
  }

  snapshot(): () => void {
    const copy = [...this.rows];
    const counter = this.counter;
    return () => {
      this.rows = [...copy];
      this.counter = counter;
    };
  }

  all(): readonly StoredSourceEvent[] {
    return this.rows;
  }

  append(
    tx: Tx,
    event: {
      readonly sourceId: string;
      readonly sourceKey: string;
      readonly kind: string;
      readonly actor: string;
      readonly newClassification: Classification | null;
      readonly reason: string;
      readonly at: Iso8601;
    },
  ): Promise<Result<{ eventId: string }>> {
    void tx;
    this.counter += 1;
    const id = `source-event-${String(this.counter).padStart(4, '0')}`;
    this.log.record(`events.append:${event.kind}`);
    this.rows.push({ id, ...event });
    if (
      (event.kind === 'reclassified' || event.kind === 'access_narrowed') &&
      event.newClassification !== null
    ) {
      const source = this.state.sources.get(event.sourceId);
      if (source !== undefined) {
        this.state.sources.set(
          event.sourceId,
          Object.freeze({ ...source, classification: event.newClassification }),
        );
      }
    }
    return Promise.resolve(ok({ eventId: id }));
  }

  currentClassification(tx: Tx, sourceId: string): Promise<Result<Classification | null>> {
    void tx;
    const row = this.sources.all().find((snapshot) => snapshot.id === sourceId);
    if (row === undefined) {
      return Promise.resolve(ok(null));
    }
    const latest = [...this.rows]
      .reverse()
      .find(
        (event) =>
          event.sourceId === sourceId &&
          (event.kind === 'reclassified' || event.kind === 'access_narrowed') &&
          event.newClassification !== null,
      );
    return Promise.resolve(ok(latest?.newClassification ?? row.classification));
  }

  hasPurgedFor(tx: Tx, sourceId: string): Promise<Result<boolean>> {
    void tx;
    return Promise.resolve(
      ok(this.rows.some((event) => event.kind === 'purged' && event.sourceId === sourceId)),
    );
  }

  hasKind(tx: Tx, sourceKey: string, kind: string): Promise<Result<boolean>> {
    void tx;
    return Promise.resolve(
      ok(this.rows.some((event) => event.kind === kind && event.sourceKey === sourceKey)),
    );
  }

  /** Clears the source id of every event of a deleted source; the source key stays. */
  detach(sourceId: string): void {
    this.rows = this.rows.map((event) =>
      event.sourceId === sourceId ? { ...event, sourceId: null } : event,
    );
  }
}

export type DirtyEntry = {
  readonly unitIds: readonly string[];
  readonly reason: 'source_event' | 'contest_recheck';
};

export class InMemoryDirtySet implements DreamDirtySet, Snapshotable {
  entries: DirtyEntry[] = [];
  private readonly log: OperationLog;

  constructor(log: OperationLog) {
    this.log = log;
  }

  snapshot(): () => void {
    const copy = [...this.entries];
    return () => {
      this.entries = [...copy];
    };
  }

  add(tx: Tx, unitIds: readonly string[], reason: DirtyEntry['reason']): Promise<Result<void>> {
    void tx;
    this.log.record(`dirty.add:${reason}:${unitIds.join(',')}`);
    this.entries.push({ unitIds: [...unitIds], reason });
    return Promise.resolve(ok(undefined));
  }

  unitsFor(reason: DirtyEntry['reason']): readonly string[] {
    return sorted(
      this.entries.filter((entry) => entry.reason === reason).flatMap((entry) => entry.unitIds),
    );
  }
}

export type RetractionCall = {
  readonly withdrawnSourceIds: readonly string[];
  readonly seedUnitIds: readonly string[];
  readonly alreadyProposed: readonly string[];
};

/** Retraction cascade double: it records each call and can flag units or fail. */
export class FakeRetractionCascade implements RetractionCascadePort {
  readonly calls: RetractionCall[] = [];
  flaggedForReview: readonly string[] = [];
  failWith: AppError | null = null;
  private readonly log: OperationLog;

  constructor(log: OperationLog) {
    this.log = log;
  }

  apply(
    tx: Tx,
    ctx: UseCaseContext,
    input: RetractionCall,
  ): Promise<
    Result<{ readonly withdrawn: readonly string[]; readonly flaggedForReview: readonly string[] }>
  > {
    void tx;
    void ctx;
    this.log.record('retraction.apply');
    this.calls.push(input);
    if (this.failWith !== null) {
      return Promise.resolve(err(this.failWith));
    }
    return Promise.resolve(
      ok({ withdrawn: input.seedUnitIds, flaggedForReview: this.flaggedForReview }),
    );
  }
}

/** File eraser double; a failure reports the path that is left behind. */
export class FakeSourceFileEraser implements SourceFileEraser {
  readonly erased: string[] = [];
  failing = false;
  private readonly converted: InMemoryConvertedMarkdown;

  constructor(converted: InMemoryConvertedMarkdown) {
    this.converted = converted;
  }

  static pathOf(sourceId: string): string {
    return `sources/${sourceId}`;
  }

  erase(sourceId: string): Promise<Result<void>> {
    if (this.failing) {
      return Promise.resolve(
        err(
          appError('external_failed', 'the snapshot file is locked', {
            path: FakeSourceFileEraser.pathOf(sourceId),
          }),
        ),
      );
    }
    this.erased.push(sourceId);
    this.converted.erase(sourceId);
    return Promise.resolve(ok(undefined));
  }
}

export class FakeBackupLister implements BackupLister {
  backups: { readonly id: string; readonly createdAt: Iso8601 }[] = [];
  failing = false;

  list(): Promise<Result<readonly { readonly id: string; readonly createdAt: Iso8601 }[]>> {
    if (this.failing) {
      return Promise.resolve(err(appError('unavailable', 'the backup store is not reachable')));
    }
    return Promise.resolve(ok(this.backups));
  }
}

/** The privacy role's delete: it is the only writer that removes a source row. */
export class InMemoryPrivacyPurge implements PrivacyPurgePort {
  readonly deleted: string[] = [];
  readonly failFor = new Set<string>();
  private readonly sources: InMemorySourceStore;
  private readonly events: InMemorySourceEvents;

  constructor(sources: InMemorySourceStore, events: InMemorySourceEvents) {
    this.sources = sources;
    this.events = events;
  }

  deleteSource(tx: Tx, sourceId: string): Promise<Result<void>> {
    void tx;
    if (this.failFor.has(sourceId)) {
      return Promise.resolve(err(appError('external_failed', 'the delete was refused')));
    }
    this.sources.remove(sourceId);
    this.events.detach(sourceId);
    this.deleted.push(sourceId);
    return Promise.resolve(ok(undefined));
  }

  listPending(
    tx: Tx,
    limit: number,
  ): Promise<Result<readonly { readonly sourceId: string; readonly snapshotSha256: string }[]>> {
    void tx;
    const pending: { sourceId: string; snapshotSha256: string }[] = [];
    for (const event of this.events.all()) {
      if (event.kind === 'purged' && event.sourceId !== null && this.sources.has(event.sourceId)) {
        pending.push({ sourceId: event.sourceId, snapshotSha256: event.sourceKey });
      }
    }
    return Promise.resolve(ok(pending.slice(0, limit)));
  }
}

/** A challenger the candidate extraction stages against, so the classifier reports a contest or duplicate. */
export type ContestScript = {
  readonly match: (statement: string) => boolean;
  readonly incumbent: NeighbourUnit;
  readonly outcome?: 'contest' | 'duplicate';
};

/** The flavour of a question proposal: a body that carries the question and who owns it. */
export const FAKE_QUESTION_FLAVOUR: UnitFlavourV2 = {
  ...FAKE_RULE_FLAVOUR,
  key: 'core/question',
  schema: {
    required: ['question', 'whyItMatters', 'owner', 'status'],
    properties: {
      question: { type: 'string' },
      whyItMatters: { type: 'string' },
      owner: { type: 'string' },
      status: { type: 'string' },
    },
  },
};

function statementOf(payload: unknown): string {
  return isRecord(payload) && typeof payload['statement'] === 'string' ? payload['statement'] : '';
}

export type IngestHarness = KnowledgeHarness & {
  readonly log: OperationLog;
  readonly reviewUow: LoggedUnitOfWork;
  readonly ingestPool: FakePoolUnitOfWork<'ingest'>;
  readonly privacyPool: FakePoolUnitOfWork<'privacy'>;
  readonly serviceDeps: AppDeps;
  readonly sourceStore: InMemorySourceStore;
  readonly converted: InMemoryConvertedMarkdown;
  readonly ingestSources: InMemoryIngestSources;
  readonly ingestProposals: InMemoryIngestProposals;
  readonly scanner: FakeClassificationScanner;
  readonly converter: FakeDocumentConverter;
  readonly models: FakeModelJobs;
  readonly extractionCache: InMemoryExtractionCache;
  readonly dedupe: FakeDedupeLookup;
  readonly alerts: RecordingAlertSink;
  readonly probeRetrieval: FakeProbeRetrieval;
  readonly tuning: RecordingEvalTuning;
  readonly registrar: DelegatingContestRegistrar;
  readonly pending: InMemoryPendingContests;
  readonly unitState: InMemoryUnitState;
  readonly dirty: InMemoryDirtySet;
  readonly sourceEvents: InMemorySourceEvents;
  readonly evidence: InMemoryEvidence;
  readonly retraction: FakeRetractionCascade;
  readonly eraser: FakeSourceFileEraser;
  readonly backups: FakeBackupLister;
  readonly purgePort: InMemoryPrivacyPurge;
  readonly contestScripts: ContestScript[];
  readonly ingestService: IngestService;
  readonly contestService: ContestService;
  readonly sourceEventService: SourceEventService;
  readonly purgeService: PrivacyPurgeService;
  /** Stages candidates whose statement matches as contests (or duplicates) of the incumbent. */
  contestWhen(script: ContestScript): void;
};

/**
 * Every ingestion, contest, source-event and purge service over the knowledge harness's stores.
 * The review, ingest and privacy pools roll all of those stores back together on a failure.
 */
export function buildIngestHarness(
  options: Parameters<typeof buildKnowledgeHarness>[0] = {},
): IngestHarness {
  const base = buildKnowledgeHarness(options);
  const log = new OperationLog();
  const sourceStore = new InMemorySourceStore(base.state);
  const converted = new InMemoryConvertedMarkdown();
  const ingestSources = new InMemoryIngestSources(sourceStore);
  const ingestProposals = new InMemoryIngestProposals(base.proposals);
  const extractionCache = new InMemoryExtractionCache();
  const alerts = new RecordingAlertSink();
  const pending = new InMemoryPendingContests(base.proposals, base.clock);
  const dirty = new InMemoryDirtySet(log);
  const sourceEvents = new InMemorySourceEvents(base.state, sourceStore, log);
  const stores: readonly Snapshotable[] = [
    base.state,
    base.proposals,
    base.approvals,
    sourceStore,
    ingestSources,
    extractionCache,
    alerts,
    pending,
    dirty,
    sourceEvents,
  ];
  const reviewUow = new LoggedUnitOfWork(stores, log);
  const ingestPool = new FakePoolUnitOfWork('ingest', stores);
  const privacyPool = new FakePoolUnitOfWork('privacy', stores);
  const serviceDeps: AppDeps = { ...base.deps, uow: reviewUow };

  const scanner = new FakeClassificationScanner();
  const converter = new FakeDocumentConverter();
  const models = new FakeModelJobs();
  const dedupe = new FakeDedupeLookup();
  const probeRetrieval = new FakeProbeRetrieval();
  const tuning = new RecordingEvalTuning();
  const registrar = new DelegatingContestRegistrar();
  const unitState = new InMemoryUnitState(base.state, log);
  const evidence = new InMemoryEvidence(base.state, log);
  const retraction = new FakeRetractionCascade(log);
  const eraser = new FakeSourceFileEraser(converted);
  const backups = new FakeBackupLister();
  const purgePort = new InMemoryPrivacyPurge(sourceStore, sourceEvents);
  const contestScripts: ContestScript[] = [];

  dedupe.handler = (candidate) =>
    contestScripts
      .filter((script) => script.match(candidate.statement))
      .map((script) => script.incumbent);

  const ingestService = new IngestService(serviceDeps, {
    ingestUow: ingestPool,
    sources: sourceStore,
    converted,
    ingestSources,
    proposals: ingestProposals,
    scanner,
    converter,
    models,
    cache: extractionCache,
    dedupe,
    alerts,
    pipeline: base.pipeline,
    probes: probeRetrieval,
    tuning,
    contests: registrar,
    sourceLifecycle: {
      currentClassification: async (sourceId) => {
        const current = await ingestPool.run((tx) =>
          sourceEvents.currentClassification(tx, sourceId),
        );
        if (!current.ok) {
          return current;
        }
        return ok(current.value ?? 'deleted');
      },
    },
  });
  const contestService = new ContestService(serviceDeps, {
    uow: reviewUow,
    pending,
    units: unitState,
    dirty,
    accept: base.accept,
    pipeline: base.pipeline,
    proposals: base.proposals,
    rejector: base.rejector,
    approvals: base.approvals,
    unitReader: base.units,
  });
  registrar.delegate = contestService;
  const sourceEventPorts = {
    privacyUow: privacyPool,
    events: sourceEvents,
    evidence,
    units: unitState,
    dirty,
    pipeline: base.pipeline,
    purge: purgePort,
    files: eraser,
    sources: sourceStore,
    retraction,
    unitReader: base.units,
  };
  const sourceEventService = new SourceEventService(serviceDeps, sourceEventPorts);
  const purgeService = new PrivacyPurgeService(serviceDeps, {
    ...sourceEventPorts,
    approvals: base.approvals,
    backups,
  });

  const previousContext = base.validatorContext.contextFor;
  base.validatorContext.contextFor = (candidate) => {
    const payload = candidate.proposal.payload;
    const declared =
      isRecord(payload) && typeof payload['flavour'] === 'string' ? payload['flavour'] : null;
    const inherited: Partial<ProposalValidatorContext> | undefined = {
      ...(declared === 'core/question' ? { flavour: FAKE_QUESTION_FLAVOUR } : {}),
      ...previousContext?.(candidate),
    };
    const statement = statementOf(payload);
    const script = contestScripts.find((entry) => entry.match(statement));
    if (script === undefined) {
      return inherited;
    }
    const duplicate = script.outcome === 'duplicate';
    const subject: Candidate = {
      assertion: 'claim',
      value: statement,
      originKey: candidate.origin.key,
      scope: 'acme/rules',
      validFrom: null,
      validTo: null,
      ordering: null,
      sameAuthorEdit: false,
    };
    const neighbour: Neighbour = {
      unitId: script.incumbent.unitId,
      rev: script.incumbent.rev,
      assertion: 'claim',
      value: duplicate ? statement : script.incumbent.statement,
      originKeys: duplicate ? [candidate.origin.key] : script.incumbent.originKeys,
      scope: 'acme/rules',
      validFrom: null,
      validTo: null,
      ordering: null,
      lockedT1: false,
    };
    return {
      ...inherited,
      update: {
        candidate: subject,
        neighbours: [neighbour],
        neighbourKeys: { [script.incumbent.unitId]: script.incumbent.unitKey },
        equivalent: (left: string, right: string) => left === right,
        relate: () => 'overlaps',
      },
    };
  };

  return {
    ...base,
    log,
    reviewUow,
    ingestPool,
    privacyPool,
    serviceDeps,
    sourceStore,
    converted,
    ingestSources,
    ingestProposals,
    scanner,
    converter,
    models,
    extractionCache,
    dedupe,
    alerts,
    probeRetrieval,
    tuning,
    registrar,
    pending,
    unitState,
    dirty,
    sourceEvents,
    evidence,
    retraction,
    eraser,
    backups,
    purgePort,
    contestScripts,
    ingestService,
    contestService,
    sourceEventService,
    purgeService,
    contestWhen: (script) => {
      contestScripts.push(script);
    },
  };
}
