// SPDX-License-Identifier: Apache-2.0
// In-memory claim, library and explainer ports for deterministic tests.

import type { AppDeps, Tx, UseCaseContext } from '@ambrosio/app-kit';
import {
  RecordingEventSink,
  newRecordingLogger,
  type RecordingLogger,
} from '@ambrosio/app-kit/testing';
import { compileBookToMarkdown, type BookAst } from '@ambrosio/book-compiler';
import type { AnchorSnapshot, KnowledgeUnit } from '@ambrosio/domain-knowledge';
import {
  appError,
  clampLimit,
  decodeCursor,
  encodeCursor,
  err,
  ok,
  type Iso8601,
  type Page,
  type Result,
} from '@ambrosio/kernel';
import type { ToggleKey, ToggleMode } from '@ambrosio/schemas';

import { ClaimService } from '../claims';
import { ExplainerService } from '../explainers';
import { LibraryService } from '../library';
import type {
  AnchorObservation,
  AnchorRepository,
  BookHtmlRenderer,
  BookHtmlStyle,
  BookMount,
  CalibratedJudge,
  CalibratedJudgeRegistry,
  ClaimAnchor,
  ClaimCheckRepository,
  ClaimCheckRow,
  ClaimPorts,
  ExplainerAgent,
  ExplainerRequest,
  ExplainerReviews,
  GitHistory,
  JudgeRequests,
  JudgeVerdict,
  LibraryBookFilter,
  LibraryBookRepository,
  LibraryBookRow,
  LibraryBookWrite,
  MetaWritePort,
  SweepRunRepository,
  SweepRunRow,
  TopicSource,
  TopicUnit,
  TopicViewSource,
  UnitEvidenceClassification,
} from '../ports/claims';
import type { ProposalCandidate } from '../validated-proposal-pipeline';
import {
  MutableClock,
  SnapshotUnitOfWork,
  TEST_WORKSPACE_ID,
  seedAcceptedUnit,
  sequentialIds,
  testContext,
  type SeedUnitOptions,
} from './accept-fakes';
import { BrainState, InMemoryUnitRepository, type Snapshotable } from './knowledge-fakes';
import {
  MutableRetrievalSettings,
  MutableToggles,
  RecordingQuestionPipeline,
} from './retrieval-fakes';

function unavailable(what: string): Result<never> {
  return err(appError('unavailable', `${what} failed on purpose`));
}

/** The stored claim rows shared by the anchor, check and sweep repositories. */
export class ClaimStoreState implements Snapshotable {
  anchors = new Map<string, ClaimAnchor>();
  checks: ClaimCheckRow[] = [];
  sweeps: SweepRunRow[] = [];
  watermarks = new Map<string, string>();

  snapshot(): () => void {
    const anchors = new Map(this.anchors);
    const checks = [...this.checks];
    const sweeps = [...this.sweeps];
    const watermarks = new Map(this.watermarks);
    return () => {
      this.anchors = new Map(anchors);
      this.checks = [...checks];
      this.sweeps = [...sweeps];
      this.watermarks = new Map(watermarks);
    };
  }
}

export class InMemoryAnchors implements AnchorRepository {
  private readonly state: ClaimStoreState;

  constructor(state: ClaimStoreState) {
    this.state = state;
  }

  listForUnit(_tx: Tx, unitId: string): Promise<Result<readonly ClaimAnchor[]>> {
    return Promise.resolve(
      ok([...this.state.anchors.values()].filter((anchor) => anchor.unitId === unitId)),
    );
  }

  index(_tx: Tx, repo: string): Promise<Result<readonly ClaimAnchor[]>> {
    return Promise.resolve(
      ok([...this.state.anchors.values()].filter((anchor) => anchor.repo === repo)),
    );
  }

  register(_tx: Tx, anchor: Omit<ClaimAnchor, 'id'>): Promise<Result<{ anchorId: string }>> {
    const anchorId = `anchor-registered-${this.state.anchors.size + 1}`;
    this.state.anchors.set(anchorId, { ...anchor, id: anchorId });
    return Promise.resolve(ok({ anchorId }));
  }
}

export class InMemoryClaimChecks implements ClaimCheckRepository {
  private readonly state: ClaimStoreState;

  constructor(state: ClaimStoreState) {
    this.state = state;
  }

  insert(_tx: Tx, row: ClaimCheckRow): Promise<Result<void>> {
    this.state.checks.push(row);
    return Promise.resolve(ok(undefined));
  }

  listForUnit(_tx: Tx, unitId: string): Promise<Result<readonly ClaimCheckRow[]>> {
    return Promise.resolve(ok(this.state.checks.filter((row) => row.unitId === unitId)));
  }
}

export class InMemorySweepRuns implements SweepRunRepository {
  private readonly state: ClaimStoreState;

  constructor(state: ClaimStoreState) {
    this.state = state;
  }

  lastWatermark(_tx: Tx, repo: string): Promise<Result<string | null>> {
    return Promise.resolve(ok(this.state.watermarks.get(repo) ?? null));
  }

  complete(_tx: Tx, row: SweepRunRow): Promise<Result<void>> {
    this.state.sweeps.push(row);
    this.state.watermarks.set(row.repo, row.toSha);
    return Promise.resolve(ok(undefined));
  }
}

/** Git history whose head, diff text and file contents the test sets. */
export class FakeGitHistory implements GitHistory {
  head = 'a'.repeat(40);
  diff = '';
  failDiff = false;
  readonly files = new Map<string, Omit<AnchorObservation, 'headSha' | 'path'>>();
  readonly snapshotRequests: { sha: string; paths: readonly string[] }[] = [];

  setFile(path: string, file: Omit<AnchorObservation, 'headSha' | 'path'>): void {
    this.files.set(path, file);
  }

  headSha(): Promise<Result<string>> {
    return Promise.resolve(ok(this.head));
  }

  diffNameStatus(): Promise<Result<string>> {
    return Promise.resolve(this.failDiff ? unavailable('git diff') : ok(this.diff));
  }

  snapshotAt(
    _repo: string,
    sha: string,
    paths: readonly string[],
  ): Promise<Result<AnchorObservation>> {
    this.snapshotRequests.push({ sha, paths });
    for (const path of paths) {
      const file = this.files.get(path);
      if (file !== undefined) {
        return Promise.resolve(ok({ ...file, headSha: sha, path }));
      }
    }
    const first = paths[0] ?? '';
    const gone: AnchorSnapshot & { content: null } = {
      headSha: sha,
      path: first,
      blobSha: null,
      snippetHash: null,
      lineStart: null,
      lineEnd: null,
      content: null,
    };
    return Promise.resolve(ok(gone));
  }
}

export class FakeJudgeRegistry implements CalibratedJudgeRegistry {
  judges: readonly CalibratedJudge[] = [];
  readonly requests: { modelClassExclude?: string }[] = [];

  eligibleJudges(
    _tx: Tx,
    input: { modelClassExclude?: string },
  ): Promise<Result<readonly CalibratedJudge[]>> {
    this.requests.push(input);
    return Promise.resolve(
      ok(this.judges.filter((judge) => judge.modelClass !== input.modelClassExclude)),
    );
  }
}

/** Judge requests answered from a queue; the last answer repeats once the queue is empty. */
export class FakeJudgeRequests implements JudgeRequests {
  readonly calls: Parameters<JudgeRequests['judge']>[0][] = [];
  private readonly answers: JudgeVerdict[] = [];
  private last: JudgeVerdict = { verdict: 'unclear', rationale: 'no evidence' };

  answer(...verdicts: readonly JudgeVerdict[]): void {
    this.answers.push(...verdicts);
  }

  judge(input: Parameters<JudgeRequests['judge']>[0]): Promise<Result<JudgeVerdict>> {
    this.calls.push(input);
    const next = this.answers.shift();
    if (next !== undefined) {
      this.last = next;
    }
    return Promise.resolve(ok(this.last));
  }
}

export class RecordingMetaWrites implements MetaWritePort {
  readonly stamps: { unitId: string; at: Iso8601; sha: string }[] = [];
  readonly moves: { anchorId: string; path: string }[] = [];

  get calls(): number {
    return this.stamps.length + this.moves.length;
  }

  stampLastVerified(_tx: Tx, unitId: string, at: Iso8601, sha: string): Promise<Result<void>> {
    this.stamps.push({ unitId, at, sha });
    return Promise.resolve(ok(undefined));
  }

  moveAnchor(_tx: Tx, anchorId: string, to: { path: string }): Promise<Result<void>> {
    this.moves.push({ anchorId, path: to.path });
    return Promise.resolve(ok(undefined));
  }
}

/** Records the proposals the sweep stages and can be told to fail. */
export class RecordingStagePipeline implements Snapshotable {
  staged: ProposalCandidate[] = [];
  fail = false;

  snapshot(): () => void {
    const staged = [...this.staged];
    return () => {
      this.staged = [...staged];
    };
  }

  stageDerivedInTx(
    _tx: Tx,
    _ctx: UseCaseContext,
    input: { readonly proposal: ProposalCandidate['proposal']; readonly originKey: string },
  ): Promise<
    Result<{ status: 'staged'; proposalId: string } | { status: 'discarded'; reasons: string[] }>
  > {
    if (this.fail) {
      return Promise.resolve(unavailable('proposal staging'));
    }
    this.staged.push({ origin: { key: input.originKey }, proposal: input.proposal });
    return Promise.resolve(ok({ status: 'staged', proposalId: input.proposal.id }));
  }
}

export type SeedClaimUnit = SeedUnitOptions & { readonly flavour?: string };

/** Seeds an accepted unit; the flavour defaults to a rule, which counts as normative. */
export function seedClaimUnit(
  state: BrainState,
  options: SeedClaimUnit,
): { readonly unit: KnowledgeUnit } {
  const seeded = seedAcceptedUnit(state, options);
  if (options.flavour === undefined) {
    return { unit: seeded.unit };
  }
  const unit: KnowledgeUnit = Object.freeze({ ...seeded.unit, flavour: options.flavour });
  state.units.set(unit.id, unit);
  return { unit };
}

export function claimAnchor(
  overrides: Partial<ClaimAnchor> & Pick<ClaimAnchor, 'id' | 'unitId'>,
): ClaimAnchor {
  return {
    repo: 'example/service',
    path: 'src/billing.ts',
    symbol: 'applyRefund',
    lineStart: 10,
    lineEnd: 20,
    blobSha: 'blob-1',
    snippetHash: 'snippet-1',
    watchGlobs: [],
    lastVerifiedSha: null,
    expectations: { symbolPresent: false, patterns: [] },
    document: null,
    ...overrides,
  };
}

export type ClaimHarness = {
  readonly deps: AppDeps;
  readonly clock: MutableClock;
  readonly toggles: MutableToggles;
  readonly events: RecordingEventSink;
  readonly uow: SnapshotUnitOfWork;
  readonly state: BrainState;
  readonly units: InMemoryUnitRepository;
  readonly store: ClaimStoreState;
  readonly git: FakeGitHistory;
  readonly registry: FakeJudgeRegistry;
  readonly judge: FakeJudgeRequests;
  readonly meta: RecordingMetaWrites;
  readonly pipeline: RecordingStagePipeline;
  readonly ports: ClaimPorts;
  readonly claims: ClaimService;
  readonly ctx: () => UseCaseContext;
};

export function buildClaimHarness(
  toggles: Partial<Record<ToggleKey, ToggleMode>> = {},
): ClaimHarness {
  const clock = new MutableClock();
  const state = new BrainState();
  const store = new ClaimStoreState();
  const pipeline = new RecordingStagePipeline();
  const uow = new SnapshotUnitOfWork([state, store, pipeline]);
  const events = new RecordingEventSink();
  const toggleReader = new MutableToggles(toggles);
  const logger: RecordingLogger = newRecordingLogger();
  const deps: AppDeps = {
    clock,
    ids: sequentialIds('dddddddd'),
    uow,
    events,
    toggles: toggleReader,
    settings: new MutableRetrievalSettings(),
    logger,
  };
  const units = new InMemoryUnitRepository(state);
  const git = new FakeGitHistory();
  const registry = new FakeJudgeRegistry();
  const judge = new FakeJudgeRequests();
  const meta = new RecordingMetaWrites();
  const ports: ClaimPorts = {
    anchors: new InMemoryAnchors(store),
    checks: new InMemoryClaimChecks(store),
    sweeps: new InMemorySweepRuns(store),
    git,
    judges: registry,
    judge,
    meta,
    units,
    pipeline,
  };
  return {
    deps,
    clock,
    toggles: toggleReader,
    events,
    uow,
    state,
    units,
    store,
    git,
    registry,
    judge,
    meta,
    pipeline,
    ports,
    claims: new ClaimService(deps, ports),
    ctx: () => testContext(),
  };
}

function matchesFilter(row: LibraryBookRow, filter: LibraryBookFilter): boolean {
  return (
    (filter.shelf === undefined || row.shelf === filter.shelf) &&
    (filter.collection === undefined || row.collections.includes(filter.collection)) &&
    (filter.tags === undefined || filter.tags.every((tag) => row.tags.includes(tag)))
  );
}

/** Library books with the compare-and-set write of the real repository. */
export class InMemoryLibraryBooks implements LibraryBookRepository, Snapshotable {
  private books = new Map<string, LibraryBookRow>();
  private mounts: { workspaceId: string; mount: BookMount }[] = [];
  upserts = 0;

  snapshot(): () => void {
    const books = new Map(this.books);
    const mounts = [...this.mounts];
    return () => {
      this.books = new Map(books);
      this.mounts = [...mounts];
    };
  }

  allMounts(): readonly BookMount[] {
    return this.mounts.map((entry) => entry.mount);
  }

  get(_tx: Tx, workspaceId: string, id: string): Promise<Result<LibraryBookRow | null>> {
    const row = this.books.get(id);
    return Promise.resolve(ok(row !== undefined && row.workspaceId === workspaceId ? row : null));
  }

  getBySlug(_tx: Tx, workspaceId: string, slug: string): Promise<Result<LibraryBookRow | null>> {
    const row = [...this.books.values()].find(
      (candidate) => candidate.workspaceId === workspaceId && candidate.slug === slug,
    );
    return Promise.resolve(ok(row ?? null));
  }

  upsert(
    _tx: Tx,
    workspaceId: string,
    book: LibraryBookWrite,
    expectedRev: number,
  ): Promise<Result<{ rev: number }>> {
    const existing = [...this.books.values()].find(
      (candidate) => candidate.workspaceId === workspaceId && candidate.slug === book.slug,
    );
    const stored = existing?.currentRev ?? 0;
    if (stored !== expectedRev) {
      return Promise.resolve(
        err(appError('conflict', 'the book changed since it was read', { stored, expectedRev })),
      );
    }
    const rev = expectedRev + 1;
    this.books.set(book.id, { ...book, currentRev: rev });
    this.upserts += 1;
    return Promise.resolve(ok({ rev }));
  }

  list(
    _tx: Tx,
    workspaceId: string,
    filter: LibraryBookFilter,
  ): Promise<Result<Page<LibraryBookRow>>> {
    let offset = 0;
    if (filter.cursor !== undefined) {
      const decoded = decodeCursor(filter.cursor);
      if (!decoded.ok) {
        return Promise.resolve(decoded);
      }
      offset = Number(decoded.value['offset'] ?? 0);
    }
    const limit = clampLimit(filter.limit);
    const matching = [...this.books.values()]
      .filter((row) => row.workspaceId === workspaceId && matchesFilter(row, filter))
      .sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
    const items = matching.slice(offset, offset + limit);
    const nextCursor =
      offset + limit < matching.length ? encodeCursor({ offset: offset + limit }) : null;
    return Promise.resolve(ok({ items, nextCursor }));
  }

  mount(_tx: Tx, workspaceId: string, mount: BookMount): Promise<Result<void>> {
    this.mounts = this.mounts.filter(
      (entry) =>
        !(
          entry.workspaceId === workspaceId &&
          entry.mount.projectId === mount.projectId &&
          entry.mount.bookId === mount.bookId
        ),
    );
    this.mounts.push({ workspaceId, mount });
    return Promise.resolve(ok(undefined));
  }

  unmount(_tx: Tx, workspaceId: string, projectId: string, bookId: string): Promise<Result<void>> {
    const before = this.mounts.length;
    this.mounts = this.mounts.filter(
      (entry) =>
        !(
          entry.workspaceId === workspaceId &&
          entry.mount.projectId === projectId &&
          entry.mount.bookId === bookId
        ),
    );
    return Promise.resolve(
      this.mounts.length === before ? err(appError('not_found', 'mount not found')) : ok(undefined),
    );
  }

  mountsForProject(
    _tx: Tx,
    workspaceId: string,
    projectId: string,
  ): Promise<Result<readonly BookMount[]>> {
    return Promise.resolve(
      ok(
        this.mounts
          .filter(
            (entry) => entry.workspaceId === workspaceId && entry.mount.projectId === projectId,
          )
          .map((entry) => entry.mount),
      ),
    );
  }
}

/** Units and topics the library reads; units come from the seeded brain state. */
export class FakeTopicSource implements TopicViewSource {
  readonly topics = new Map<
    string,
    {
      title: string;
      unitIds: readonly string[];
      relations: TopicSource['relations'];
      backlinks: readonly string[];
    }
  >();

  private readonly state: BrainState;

  constructor(state: BrainState) {
    this.state = state;
  }

  setTopic(
    key: string,
    topic: {
      title: string;
      unitIds: readonly string[];
      relations?: TopicSource['relations'];
      backlinks?: readonly string[];
    },
  ): void {
    this.topics.set(key, {
      title: topic.title,
      unitIds: topic.unitIds,
      relations: topic.relations ?? [],
      backlinks: topic.backlinks ?? [],
    });
  }

  /** Units whose evidence cannot be read; the library treats them as restricted. */
  readonly unreadableEvidence = new Set<string>();
  private readonly evidence = new Map<string, readonly UnitEvidenceClassification[]>();

  setEvidence(unitId: string, rows: readonly UnitEvidenceClassification[]): void {
    this.evidence.set(unitId, rows);
  }

  evidenceClassifications(
    _tx: Tx,
    _workspaceId: string,
    unitIds: readonly string[],
  ): Promise<Result<ReadonlyMap<string, readonly UnitEvidenceClassification[]>>> {
    const found = new Map<string, readonly UnitEvidenceClassification[]>();
    for (const unitId of unitIds) {
      if (!this.unreadableEvidence.has(unitId)) {
        found.set(unitId, this.evidence.get(unitId) ?? []);
      }
    }
    return Promise.resolve(ok(found));
  }

  load(_tx: Tx, workspaceId: string, key: string): Promise<Result<TopicSource | null>> {
    const topic = this.topics.get(key);
    if (topic === undefined) {
      return Promise.resolve(ok(null));
    }
    const units: TopicUnit[] = [];
    for (const unitId of topic.unitIds) {
      const unit = this.state.units.get(unitId);
      const revision = [...this.state.revisions.values()].find((rev) => rev.unitId === unitId);
      if (unit !== undefined && unit.workspaceId === workspaceId && revision !== undefined) {
        units.push({ unit, revision });
      }
    }
    return Promise.resolve(
      ok({
        title: topic.title,
        units,
        relations: topic.relations,
        backlinks: topic.backlinks,
      }),
    );
  }

  unitsByKeys(
    _tx: Tx,
    workspaceId: string,
    keys: readonly string[],
  ): Promise<Result<readonly KnowledgeUnit[]>> {
    return Promise.resolve(
      ok(
        [...this.state.units.values()].filter(
          (unit) => unit.workspaceId === workspaceId && keys.includes(unit.key),
        ),
      ),
    );
  }
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Renders a book as escaped text inside a page that names the policy it was rendered under. */
export class FakeBookHtmlRenderer implements BookHtmlRenderer {
  readonly styles: BookHtmlStyle[] = [];
  /** Text appended to every page, to emulate an adapter that leaks a network reference. */
  trailer = '';

  render(ast: BookAst, options: { readonly csp: BookHtmlStyle }): Result<string> {
    this.styles.push(options.csp);
    const body = escapeHtml(compileBookToMarkdown(ast));
    return ok(
      `<html data-csp="${options.csp}"><body><pre>${body}</pre>${this.trailer}</body></html>`,
    );
  }
}

export class FakeExplainerAgent implements ExplainerAgent {
  output: unknown = {};
  readonly requests: ExplainerRequest[] = [];

  draft(request: ExplainerRequest): Promise<Result<unknown>> {
    this.requests.push(request);
    return Promise.resolve(ok(this.output));
  }
}

export class FakeExplainerReviews implements ExplainerReviews {
  readonly reviewed = new Set<string>();

  humanReviewRecorded(
    _tx: Tx,
    _workspaceId: string,
    explainerId: string,
  ): Promise<Result<boolean>> {
    return Promise.resolve(ok(this.reviewed.has(explainerId)));
  }
}

export type LibraryHarness = {
  readonly deps: AppDeps;
  readonly clock: MutableClock;
  readonly toggles: MutableToggles;
  readonly events: RecordingEventSink;
  readonly uow: SnapshotUnitOfWork;
  readonly state: BrainState;
  readonly books: InMemoryLibraryBooks;
  readonly topics: FakeTopicSource;
  readonly renderer: FakeBookHtmlRenderer;
  readonly agent: FakeExplainerAgent;
  readonly reviews: FakeExplainerReviews;
  readonly pipeline: RecordingQuestionPipeline;
  readonly library: LibraryService;
  readonly explainers: ExplainerService;
  readonly ctx: (workspaceId?: string) => UseCaseContext;
};

export function buildLibraryHarness(
  toggles: Partial<Record<ToggleKey, ToggleMode>> = {},
): LibraryHarness {
  const clock = new MutableClock();
  const state = new BrainState();
  const books = new InMemoryLibraryBooks();
  const uow = new SnapshotUnitOfWork([state, books]);
  const events = new RecordingEventSink();
  const toggleReader = new MutableToggles(toggles);
  const deps: AppDeps = {
    clock,
    ids: sequentialIds('eeeeeeee'),
    uow,
    events,
    toggles: toggleReader,
    settings: new MutableRetrievalSettings(),
    logger: newRecordingLogger(),
  };
  const topics = new FakeTopicSource(state);
  const renderer = new FakeBookHtmlRenderer();
  const agent = new FakeExplainerAgent();
  const reviews = new FakeExplainerReviews();
  const pipeline = new RecordingQuestionPipeline();
  const library = new LibraryService(deps, { books, topics, renderer });
  const explainers = new ExplainerService(deps, {
    agent,
    reviews,
    renderer,
    pipeline,
    library,
  });
  return {
    deps,
    clock,
    toggles: toggleReader,
    events,
    uow,
    state,
    books,
    topics,
    renderer,
    agent,
    reviews,
    pipeline,
    library,
    explainers,
    ctx: (workspaceId: string = TEST_WORKSPACE_ID) => testContext(undefined, workspaceId),
  };
}
