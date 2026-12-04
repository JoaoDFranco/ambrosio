// SPDX-License-Identifier: Apache-2.0
// In-memory retrieval and context-compilation ports for deterministic tests. Every fake counts
// its calls per channel.

import type { AppDeps, Tx, UseCaseContext } from '@ambrosio/app-kit';
import {
  InMemoryUnitOfWork,
  RecordingEventSink,
  newRecordingLogger,
  type RecordingLogger,
} from '@ambrosio/app-kit/testing';
import type { ChangeRecord, Classification, RelationKind } from '@ambrosio/domain-knowledge';
import { appError, err, ok, sha256Hex, type Iso8601, type Result } from '@ambrosio/kernel';
import {
  isToggleModeOn,
  settingDefault,
  TOGGLES,
  type SettingKey,
  type SettingValue,
  type ToggleKey,
  type ToggleMode,
} from '@ambrosio/schemas';

import type {
  BagLookup,
  BagReferenceItem,
  BlobAnchorChecker,
  CachedRetrieval,
  ContextBlockRenderer,
  ContextPorts,
  CrossWorkspaceLinks,
  HardFilters,
  IndexUnit,
  PackBlock,
  PackUseRatioStore,
  PromptClassificationGate,
  RelationEdge,
  RetrievalCache,
  RetrievalIndex,
  RetrievalPorts,
  Reranker,
  ShapedRetrievalQuery,
  UnitPolicyState,
} from '../ports/retrieval';
import { ContextCompilerService } from '../context-pack-v2-service';
import { RetrievalService } from '../retrieval-v2-service';
import type { ProposalCandidate, SubmitOutcome } from '../validated-proposal-pipeline';
import { MutableClock, TEST_WORKSPACE_ID, sequentialIds, testContext } from './accept-fakes';

export type RetrievalChannelName = 'structural' | 'lexical' | 'semantic' | 'relations';

/** A unit as the index serves it; every field has a deterministic default. */
export function indexUnit(unitKey: string, overrides: Partial<IndexUnit> = {}): IndexUnit {
  const hex = sha256Hex(unitKey);
  return {
    unitId: `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`,
    unitKey,
    rev: 1,
    workspaceId: TEST_WORKSPACE_ID,
    brainScope: 'workspace',
    classification: 'internal',
    unitStatus: 'accepted',
    confidence: 'supported',
    machineOnly: false,
    disputed: false,
    stale: false,
    flags: [],
    changeset: null,
    validFrom: null,
    validTo: null,
    statement: `Statement of ${unitKey}`,
    concepts: [],
    successor: null,
    originBrain: null,
    anchors: [],
    activityFactor: 1,
    anchoredCommitCount28d: 0,
    confidenceMethod: 'calibrated-band',
    calibrationVersion: 1,
    ...overrides,
  };
}

/** Relation edge from `from` to the neighbour. */
export function relationEdge(
  from: IndexUnit,
  neighbour: IndexUnit,
  kind: RelationKind = 'supports',
): RelationEdge {
  return { from: from.unitId, to: neighbour.unitId, kind, neighbour };
}

function failure(channel: string): Result<never> {
  return err(appError('unavailable', `${channel} failed on purpose`));
}

/** Candidate index whose channel results the test sets and whose calls are counted. */
export class FakeRetrievalIndex implements RetrievalIndex {
  readonly calls: Record<
    | RetrievalChannelName
    | 'degrees'
    | 'currentEpoch'
    | 'currentWatermark'
    | 'policyOf'
    | 'changesBetween',
    number
  > = {
    structural: 0,
    lexical: 0,
    semantic: 0,
    relations: 0,
    degrees: 0,
    currentEpoch: 0,
    currentWatermark: 0,
    policyOf: 0,
    changesBetween: 0,
  };
  structuralUnits: readonly IndexUnit[] = [];
  lexicalUnits: readonly IndexUnit[] = [];
  /** Lexical results per leading lexical query; queries not listed return `lexicalUnits`. */
  lexicalUnitsByQuery = new Map<string, readonly IndexUnit[]>();
  semanticUnits: readonly IndexUnit[] = [];
  edges: readonly RelationEdge[] = [];
  degreeByUnit = new Map<string, number>();
  changes: readonly ChangeRecord[] = [];
  epoch = 1;
  watermark = 1;
  readonly failing = new Set<RetrievalChannelName>();
  lastQuery: ShapedRetrievalQuery | null = null;
  lastRelationFilters: HardFilters | null = null;
  lastChangeWindow: { readonly fromWatermark: number; readonly toWatermark: number } | null = null;
  private readonly classifications = new Map<string, string>();
  private readonly registered = new Map<string, IndexUnit>();

  /** Makes units known to `policyOf` without putting them in a channel. */
  register(...units: readonly IndexUnit[]): void {
    for (const unit of units) {
      this.registered.set(unit.unitId, unit);
    }
  }

  /** The classification the index reports from now on, as after a reclassification. */
  reclassify(unitId: string, classification: string): void {
    this.classifications.set(unitId, classification);
  }

  structural(_tx: Tx, q: ShapedRetrievalQuery): Promise<Result<readonly IndexUnit[]>> {
    this.calls.structural += 1;
    this.lastQuery = q;
    return Promise.resolve(
      this.failing.has('structural') ? failure('structural') : ok(this.structuralUnits),
    );
  }

  lexical(_tx: Tx, q: ShapedRetrievalQuery): Promise<Result<readonly IndexUnit[]>> {
    this.calls.lexical += 1;
    this.lastQuery = q;
    return Promise.resolve(
      this.failing.has('lexical')
        ? failure('lexical')
        : ok(this.lexicalUnitsByQuery.get(q.shaped.lex[0] ?? '') ?? this.lexicalUnits),
    );
  }

  semantic(_tx: Tx, q: ShapedRetrievalQuery): Promise<Result<readonly IndexUnit[]>> {
    this.calls.semantic += 1;
    this.lastQuery = q;
    return Promise.resolve(
      this.failing.has('semantic') ? failure('semantic') : ok(this.semanticUnits),
    );
  }

  relations(
    _tx: Tx,
    seeds: readonly string[],
    filters: HardFilters,
  ): Promise<Result<readonly RelationEdge[]>> {
    this.calls.relations += 1;
    this.lastRelationFilters = filters;
    if (this.failing.has('relations')) {
      return Promise.resolve(failure('relations'));
    }
    const wanted = new Set(seeds);
    return Promise.resolve(ok(this.edges.filter((edge) => wanted.has(edge.from))));
  }

  degrees(_tx: Tx, unitIds: readonly string[]): Promise<Result<ReadonlyMap<string, number>>> {
    this.calls.degrees += 1;
    return Promise.resolve(
      ok(new Map(unitIds.map((id) => [id, this.degreeByUnit.get(id) ?? 1] as const))),
    );
  }

  currentEpoch(): Promise<Result<number>> {
    this.calls.currentEpoch += 1;
    return Promise.resolve(ok(this.epoch));
  }

  currentWatermark(): Promise<Result<number>> {
    this.calls.currentWatermark += 1;
    return Promise.resolve(ok(this.watermark));
  }

  policyOf(
    _tx: Tx,
    unitIds: readonly string[],
  ): Promise<Result<ReadonlyMap<string, UnitPolicyState>>> {
    this.calls.policyOf += 1;
    const known = new Map<string, IndexUnit>(this.registered);
    for (const unit of [
      ...this.structuralUnits,
      ...this.lexicalUnits,
      ...this.semanticUnits,
      ...this.edges.map((edge) => edge.neighbour),
    ]) {
      known.set(unit.unitId, unit);
    }
    const states = new Map<string, UnitPolicyState>();
    for (const id of unitIds) {
      const unit = known.get(id);
      if (unit !== undefined) {
        states.set(id, {
          workspaceId: unit.workspaceId,
          classification: this.classifications.get(id) ?? unit.classification,
          unitStatus: unit.unitStatus,
        });
      }
    }
    return Promise.resolve(ok(states));
  }

  changesBetween(
    _tx: Tx,
    input: {
      readonly workspaceId: string;
      readonly fromWatermark: number;
      readonly toWatermark: number;
    },
  ): Promise<Result<readonly ChangeRecord[]>> {
    this.calls.changesBetween += 1;
    this.lastChangeWindow = {
      fromWatermark: input.fromWatermark,
      toWatermark: input.toWatermark,
    };
    return Promise.resolve(ok(this.changes));
  }
}

/** Cache keyed by hash with scope-based invalidation. */
export class FakeRetrievalCache implements RetrievalCache {
  readonly entries = new Map<string, CachedRetrieval>();
  gets = 0;
  puts = 0;
  invalidations: (readonly string[])[] = [];
  failPut = false;
  failGet = false;

  get(_tx: Tx, keyHash: string): Promise<Result<CachedRetrieval | null>> {
    this.gets += 1;
    if (this.failGet) {
      return Promise.resolve(failure('cache read'));
    }
    return Promise.resolve(ok(this.entries.get(keyHash) ?? null));
  }

  put(_tx: Tx, entry: CachedRetrieval): Promise<Result<void>> {
    this.puts += 1;
    if (this.failPut) {
      return Promise.resolve(failure('cache write'));
    }
    this.entries.set(entry.keyHash, entry);
    return Promise.resolve(ok(undefined));
  }

  invalidateScopes(_tx: Tx, scopes: readonly string[]): Promise<Result<number>> {
    this.invalidations.push(scopes);
    let removed = 0;
    for (const [key, entry] of [...this.entries]) {
      const hit = scopes.some((scope) => {
        if (scope === '*') {
          return true;
        }
        const separator = scope.indexOf(':');
        const workspaceId = scope.slice(0, separator);
        if (workspaceId !== entry.workspaceId) {
          return false;
        }
        return (
          scope.endsWith(':*') ||
          entry.scopes.includes(scope) ||
          entry.scopes.includes(`${entry.workspaceId}:*`)
        );
      });
      if (hit) {
        this.entries.delete(key);
        removed += 1;
      }
    }
    return Promise.resolve(ok(removed));
  }
}

/** Reranker with fixed scores per unit id; units without a score get `fallback`. */
export class FakeReranker implements Reranker {
  scores = new Map<string, number>();
  fallback = 0.5;
  calls = 0;
  fail = false;
  lastItems: readonly { readonly id: string; readonly text: string }[] = [];

  rerank(input: {
    readonly query: string;
    readonly items: readonly { readonly id: string; readonly text: string }[];
  }): Promise<Result<ReadonlyMap<string, number>>> {
    this.calls += 1;
    this.lastItems = input.items;
    if (this.fail) {
      return Promise.resolve(failure('rerank'));
    }
    return Promise.resolve(
      ok(new Map(input.items.map((item) => [item.id, this.scores.get(item.id) ?? this.fallback]))),
    );
  }
}

/** Cross-workspace links allowed per ordered workspace pair. */
export class FakeCrossWorkspaceLinks implements CrossWorkspaceLinks {
  private readonly allowed = new Set<string>();
  calls = 0;
  fail = false;

  allow(fromWorkspaceId: string, unitWorkspaceId: string): void {
    this.allowed.add(`${fromWorkspaceId}>${unitWorkspaceId}`);
  }

  isAllowed(_tx: Tx, fromWorkspaceId: string, unitWorkspaceId: string): Promise<Result<boolean>> {
    this.calls += 1;
    if (this.fail) {
      return Promise.resolve(failure('link check'));
    }
    return Promise.resolve(ok(this.allowed.has(`${fromWorkspaceId}>${unitWorkspaceId}`)));
  }
}

export class FakeBagLookup implements BagLookup {
  references: readonly BagReferenceItem[] = [];
  snapshotHash = `sha256:${'b'.repeat(64)}`;
  calls = 0;
  lastInput: { agentKey: string; scope: string; includeCandidates: boolean } | null = null;

  forStep(
    _tx: Tx,
    input: {
      readonly agentKey: string;
      readonly scope: string;
      readonly includeCandidates: boolean;
    },
  ): Promise<
    Result<{ readonly references: readonly BagReferenceItem[]; readonly snapshotHash: string }>
  > {
    this.calls += 1;
    this.lastInput = { ...input };
    return Promise.resolve(ok({ references: this.references, snapshotHash: this.snapshotHash }));
  }
}

/** Blocks the refs the test names and anything declared restricted. */
export class FakePromptClassificationGate implements PromptClassificationGate {
  readonly blockedRefs = new Set<string>();
  readonly blockedFragments: string[] = [];
  readonly checked: string[] = [];

  check(item: {
    readonly ref: string;
    readonly text: string;
    readonly declared: Classification | null;
  }): Result<{ readonly allowed: boolean; readonly classification: Classification }> {
    this.checked.push(item.ref);
    const blockedByText = this.blockedFragments.some((fragment) => item.text.includes(fragment));
    const restricted =
      item.declared === 'restricted' || this.blockedRefs.has(item.ref) || blockedByText;
    return ok({
      allowed: !restricted,
      classification: restricted ? 'restricted' : (item.declared ?? 'internal'),
    });
  }
}

/** Renders each block as a heading line with flags, then its text. */
export class PlainContextBlockRenderer implements ContextBlockRenderer {
  render(blocks: readonly PackBlock[]): string {
    return blocks
      .map((block) => {
        const flags = block.flags.length > 0 ? ` ${block.flags.join(' ')}` : '';
        return `## ${block.kind} ${block.ref}${flags}\n${block.text}`;
      })
      .join('\n\n');
  }
}

export class FakeBlobAnchorChecker implements BlobAnchorChecker {
  changedUnitIds = new Set<string>();
  readonly calls: {
    repo: string;
    baseCommit: string;
    anchors: readonly { unitId: string; path: string; blobSha: string }[];
  }[] = [];
  fail = false;

  check(input: {
    readonly repo: string;
    readonly baseCommit: string;
    readonly anchors: readonly {
      readonly unitId: string;
      readonly path: string;
      readonly blobSha: string;
    }[];
  }): Promise<Result<ReadonlySet<string>>> {
    this.calls.push({ ...input });
    if (this.fail) {
      return Promise.resolve(failure('anchor check'));
    }
    return Promise.resolve(ok(this.changedUnitIds));
  }
}

export type PackUseRow = { readonly stepId: string; readonly at: Iso8601; readonly ratio: number };

export class InMemoryPackUseStore implements PackUseRatioStore {
  readonly rows: PackUseRow[] = [];
  failRecord = false;

  record(_tx: Tx, row: PackUseRow): Promise<Result<void>> {
    if (this.failRecord) {
      return Promise.resolve(failure('pack use write'));
    }
    this.rows.push(row);
    return Promise.resolve(ok(undefined));
  }

  medianSince(tx: Tx, sinceIso: Iso8601, untilIso?: Iso8601): Promise<Result<number | null>> {
    void tx;
    const selected = this.rows
      .filter((row) => row.at >= sinceIso && (untilIso === undefined || row.at < untilIso))
      .map((row) => row.ratio)
      .sort((a, b) => a - b);
    if (selected.length === 0) {
      return Promise.resolve(ok(null));
    }
    const mid = Math.floor(selected.length / 2);
    const median =
      selected.length % 2 === 1
        ? (selected[mid] ?? 0)
        : ((selected[mid - 1] ?? 0) + (selected[mid] ?? 0)) / 2;
    return Promise.resolve(ok(median));
  }
}

/** Records submitted candidates; a candidate with a known proposal id is a no-op. */
export class RecordingQuestionPipeline {
  readonly submitted: ProposalCandidate[] = [];
  private readonly ids = new Set<string>();
  fail = false;

  submit(_ctx: UseCaseContext, candidate: ProposalCandidate): Promise<Result<SubmitOutcome>> {
    if (this.fail) {
      return Promise.resolve(failure('pipeline'));
    }
    if (this.ids.has(candidate.proposal.id)) {
      return Promise.resolve(ok({ status: 'noop' }));
    }
    this.ids.add(candidate.proposal.id);
    this.submitted.push(candidate);
    return Promise.resolve(
      ok({ status: 'staged', proposalId: candidate.proposal.id, classification: 'ADD' }),
    );
  }
}

/** Toggle reader whose modes the test changes between calls. */
export class MutableToggles {
  private readonly modes = new Map<ToggleKey, ToggleMode>();

  constructor(overrides: Partial<Record<ToggleKey, ToggleMode>> = {}) {
    for (const [key, mode] of Object.entries(overrides)) {
      this.modes.set(key as ToggleKey, mode);
    }
  }

  set(key: ToggleKey, mode: ToggleMode): void {
    this.modes.set(key, mode);
  }

  mode(key: ToggleKey): ToggleMode {
    return this.modes.get(key) ?? TOGGLES[key].default;
  }

  isOn(key: ToggleKey): boolean {
    return isToggleModeOn(this.mode(key));
  }
}

/** Settings reader whose values the test changes between calls. */
export class MutableRetrievalSettings {
  private readonly overrides = new Map<SettingKey, unknown>();

  set<K extends SettingKey>(key: K, value: SettingValue<K>): void {
    this.overrides.set(key, value);
  }

  get<K extends SettingKey>(key: K): SettingValue<K> {
    if (this.overrides.has(key)) {
      return this.overrides.get(key) as SettingValue<K>;
    }
    return settingDefault(key);
  }
}

export type RetrievalHarness = {
  readonly deps: AppDeps;
  readonly clock: MutableClock;
  readonly toggles: MutableToggles;
  readonly settings: MutableRetrievalSettings;
  readonly logger: RecordingLogger;
  readonly uow: InMemoryUnitOfWork;
  readonly events: RecordingEventSink;
  readonly index: FakeRetrievalIndex;
  readonly cache: FakeRetrievalCache;
  readonly reranker: FakeReranker;
  readonly links: FakeCrossWorkspaceLinks;
  readonly ports: RetrievalPorts;
  readonly retrieval: RetrievalService;
  readonly ctx: () => UseCaseContext;
};

export function buildRetrievalHarness(
  toggles: Partial<Record<ToggleKey, ToggleMode>> = {},
): RetrievalHarness {
  const clock = new MutableClock();
  const uow = new InMemoryUnitOfWork();
  const events = new RecordingEventSink();
  const toggleReader = new MutableToggles(toggles);
  const settings = new MutableRetrievalSettings();
  const logger = newRecordingLogger();
  const deps: AppDeps = {
    clock,
    ids: sequentialIds('cccccccc'),
    uow,
    events,
    toggles: toggleReader,
    settings,
    logger,
  };
  const index = new FakeRetrievalIndex();
  const cache = new FakeRetrievalCache();
  const reranker = new FakeReranker();
  const links = new FakeCrossWorkspaceLinks();
  const ports: RetrievalPorts = { index, cache, reranker, links };
  return {
    deps,
    clock,
    toggles: toggleReader,
    settings,
    logger,
    uow,
    events,
    index,
    cache,
    reranker,
    links,
    ports,
    retrieval: new RetrievalService(deps, ports),
    ctx: () => testContext(),
  };
}

export type ContextHarness = RetrievalHarness & {
  readonly bags: FakeBagLookup;
  readonly gate: FakePromptClassificationGate;
  readonly renderer: PlainContextBlockRenderer;
  readonly anchors: FakeBlobAnchorChecker;
  readonly packUse: InMemoryPackUseStore;
  readonly pipeline: RecordingQuestionPipeline;
  readonly contextPorts: ContextPorts;
  readonly compiler: ContextCompilerService;
};

export function buildContextHarness(
  toggles: Partial<Record<ToggleKey, ToggleMode>> = {},
): ContextHarness {
  const base = buildRetrievalHarness(toggles);
  const bags = new FakeBagLookup();
  const gate = new FakePromptClassificationGate();
  const renderer = new PlainContextBlockRenderer();
  const anchors = new FakeBlobAnchorChecker();
  const packUse = new InMemoryPackUseStore();
  const pipeline = new RecordingQuestionPipeline();
  const contextPorts: ContextPorts = {
    ...base.ports,
    bags,
    gate,
    renderer,
    anchors,
    packUse,
    pipeline,
  };
  return {
    ...base,
    bags,
    gate,
    renderer,
    anchors,
    packUse,
    pipeline,
    contextPorts,
    compiler: new ContextCompilerService(base.deps, contextPorts),
  };
}
