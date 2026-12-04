/* eslint-disable @typescript-eslint/require-await -- in-memory doubles implement async ports without awaiting */
// SPDX-License-Identifier: Apache-2.0
// In-memory fakes of the Dream cycle ports and a harness that wires the core, the orchestrator and
// the retirement runner on top of them.

import type { AppDeps, Tx, UseCaseContext } from '@ambrosio/app-kit';
import {
  InMemoryUnitOfWork,
  RecordingEventSink,
  StaticSettings,
  StaticToggles,
  newRecordingLogger,
  type RecordingLogger,
} from '@ambrosio/app-kit/testing';
import type { Neighbour } from '@ambrosio/domain-knowledge';
import {
  appError,
  canonicalJson,
  err,
  ok,
  toIso,
  type Iso8601,
  type Page,
  type Result,
} from '@ambrosio/kernel';
import type { KnowledgeUnitScope, ToggleKey, ToggleMode } from '@ambrosio/schemas';

import { DreamCoreV2, type DreamCorePorts } from '../dream-core-v2';
import { DreamOrchestratorV2, type DreamOrchestratorPorts } from '../dream-orchestrator-v2';
import type {
  BrainGraphLintRepository,
  CandidateDraft,
  CandidateRequest,
  ChapterView,
  CloudReplicaGate,
  ContestRecheckPort,
  ContestRecheckReader,
  DirtyEntry,
  DreamCacheKey,
  DreamDirtyStore,
  DreamModelCache,
  DreamModels,
  DreamRunRepository,
  DreamRunRow,
  DreamRunStatus,
  DreamSourceCursor,
  DreamSpendMeter,
  DreamUnitReader,
  DreamUnitView,
  EpisodeRef,
  GraphLintFinding,
  HostConditions,
  HostSnapshot,
  MorningTriage,
  MorningTriageSink,
  NeighbourContext,
  PendingContestRef,
  StageCheckpoint,
  SummaryDraft,
  SummaryRequest,
  T3Probe,
  T3ProbeRunner,
  T3UnitSource,
  T3UnitView,
} from '../ports/dream-v2';
import type { UnitProposalPayload } from '../ports/knowledge';
import { T3RetirementRunner } from '../t3-retirement-runner';
import type {
  PrepareOutcome,
  PreparedProposal,
  ProposalCandidate,
  StagedProposal,
  SubmitOutcome,
  ValidatedProposalPipeline,
} from '../validated-proposal-pipeline';
import { MutableClock, sequentialIds, testContext } from './accept-fakes';

export function dreamTestScope(): KnowledgeUnitScope {
  return { domains: ['platform'], concepts: [], repos: [] };
}

export function dreamUnit(
  overrides: Partial<DreamUnitView> & { readonly id: string },
): DreamUnitView {
  return {
    key: `acme/${overrides.id}`,
    flavour: 'business-rule',
    schemaId: 'ambrosio.ku/business-rule@1',
    revisionId: `rev-${overrides.id}`,
    rev: 1,
    statement: `Statement of ${overrides.id}.`,
    body: { rule: `Statement of ${overrides.id}.` },
    scope: dreamTestScope(),
    dok: 1,
    classification: 'internal',
    halfLife: 'medium',
    confidence: 'supported',
    tier: 'T2',
    locked: false,
    ...overrides,
  };
}

export function dreamEpisode(sourceId: string, overrides: Partial<EpisodeRef> = {}): EpisodeRef {
  return {
    sourceId,
    scope: 'acme',
    text: `Episode text of ${sourceId}.`,
    contentHash: `hash-${sourceId}`,
    citedUnitIds: [],
    ...overrides,
  };
}

export function candidateDraft(
  overrides: Partial<CandidateDraft> & { readonly unitKey: string },
): CandidateDraft {
  return {
    flavour: 'business-rule',
    schemaId: 'ambrosio.ku/business-rule@1',
    assertion: `Assertion for ${overrides.unitKey}.`,
    value: null,
    statement: `Statement for ${overrides.unitKey}.`,
    body: { rule: `Statement for ${overrides.unitKey}.` },
    scope: dreamTestScope(),
    dok: 1,
    classification: 'internal',
    halfLife: 'medium',
    confidence: 'supported',
    validFrom: null,
    validTo: null,
    evidence: [{ locator: { start: 0, end: 4 }, quote: 'Epis', stance: 'supports' }],
    ...overrides,
  };
}

export function unitPayloadOf(statement: string): UnitProposalPayload {
  return {
    origin: 'machine',
    schemaId: 'ambrosio.ku/business-rule@1',
    body: { rule: statement },
    statement,
    humanStatement: null,
    machineStatement: statement,
    dok: 1,
    classification: 'internal',
    halfLife: 'medium',
    confidence: 'supported',
    scope: { domains: ['platform'], concepts: [], repos: [] },
  };
}

export class FakeDreamRunRepository implements DreamRunRepository {
  readonly rows = new Map<string, DreamRunRow>();
  readonly checkpoints: StageCheckpoint[] = [];
  private readonly workspaceEpochs = new Map<string, number>();
  afterCommit: ((checkpoint: StageCheckpoint) => void) | null = null;
  private readonly clock: MutableClock;
  private readonly nextId: () => string;

  constructor(clock: MutableClock, nextId: () => string) {
    this.clock = clock;
    this.nextId = nextId;
  }

  async acquireLease(
    _tx: Tx,
    input: Parameters<DreamRunRepository['acquireLease']>[1],
  ): Promise<Result<DreamRunRow | null>> {
    const nowMs = Date.parse(input.now);
    const live = (row: DreamRunRow): boolean =>
      row.status === 'running' && Date.parse(row.leaseExpiresAt) > nowMs;
    const expiresAt = new Date(nowMs + input.ttlMs).toISOString();
    if (input.resumeRunId !== null) {
      const existing = this.rows.get(input.resumeRunId);
      if (existing === undefined) {
        return err(appError('not_found', 'dream run not found'));
      }
      if (live(existing)) {
        return ok(null);
      }
      const resumed: DreamRunRow = {
        ...existing,
        leaseEpoch: this.bumpEpoch(existing.workspaceId),
        leaseHolder: input.holder,
        leaseExpiresAt: expiresAt,
      };
      this.rows.set(resumed.id, resumed);
      return ok(resumed);
    }
    for (const row of this.rows.values()) {
      if (row.workspaceId === input.workspaceId && live(row)) {
        return ok(null);
      }
    }
    const first = input.stagesPlanned[0] ?? 1;
    const created: DreamRunRow = {
      id: this.nextId(),
      workspaceId: input.workspaceId,
      mode: input.mode,
      scope: input.scope,
      stage: first,
      stagesPlanned: input.stagesPlanned,
      status: 'running',
      leaseEpoch: this.bumpEpoch(input.workspaceId),
      leaseHolder: input.holder,
      leaseExpiresAt: expiresAt,
      startedAt: input.now,
      activeMs: 0,
    };
    this.rows.set(created.id, created);
    return ok(created);
  }

  private bumpEpoch(workspaceId: string): number {
    const next = (this.workspaceEpochs.get(workspaceId) ?? 0) + 1;
    this.workspaceEpochs.set(workspaceId, next);
    return next;
  }

  private isCurrent(row: DreamRunRow, epoch: number): boolean {
    return row.leaseEpoch === epoch && this.workspaceEpochs.get(row.workspaceId) === epoch;
  }

  async renewLease(
    _tx: Tx,
    input: {
      runId: string;
      holder: string;
      epoch: number;
      activeMs: number;
      now: Iso8601;
      ttlMs: number;
    },
  ): Promise<Result<boolean>> {
    const row = this.rows.get(input.runId);
    if (
      row === undefined ||
      !this.isCurrent(row, input.epoch) ||
      row.leaseHolder !== input.holder ||
      Date.parse(row.leaseExpiresAt) <= Date.parse(input.now)
    ) {
      return ok(false);
    }
    this.rows.set(row.id, {
      ...row,
      activeMs: input.activeMs,
      leaseExpiresAt: new Date(Date.parse(input.now) + input.ttlMs).toISOString(),
    });
    return ok(true);
  }

  async commitCheckpoint(_tx: Tx, checkpoint: StageCheckpoint): Promise<Result<void>> {
    const row = this.rows.get(checkpoint.runId);
    if (row === undefined) {
      return err(appError('not_found', 'dream run not found'));
    }
    if (!this.isCurrent(row, checkpoint.leaseEpoch)) {
      return err(appError('conflict', 'checkpoint belongs to a stale lease epoch'));
    }
    this.checkpoints.push(checkpoint);
    this.rows.set(row.id, { ...row, stage: checkpoint.stage });
    this.afterCommit?.(checkpoint);
    return ok(undefined);
  }

  async latestCheckpoint(_tx: Tx, runId: string): Promise<Result<StageCheckpoint | null>> {
    const mine = this.checkpoints.filter((checkpoint) => checkpoint.runId === runId);
    return ok(mine[mine.length - 1] ?? null);
  }

  async setStatus(
    _tx: Tx,
    input: { runId: string; epoch: number; status: DreamRunStatus },
  ): Promise<Result<void>> {
    const row = this.rows.get(input.runId);
    if (row === undefined) {
      return err(appError('not_found', 'dream run not found'));
    }
    if (!this.isCurrent(row, input.epoch)) {
      return err(appError('conflict', 'status change belongs to a stale lease epoch'));
    }
    this.rows.set(row.id, { ...row, status: input.status });
    return ok(undefined);
  }

  async get(_tx: Tx, runId: string): Promise<Result<DreamRunRow | null>> {
    return ok(this.rows.get(runId) ?? null);
  }

  async list(_tx: Tx, workspaceId: string, limit: number): Promise<Result<readonly DreamRunRow[]>> {
    const mine = [...this.rows.values()].filter((row) => row.workspaceId === workspaceId);
    return ok(mine.reverse().slice(0, limit));
  }

  /** Simulates another worker taking over the lease. */
  stealLease(runId: string): void {
    const row = this.rows.get(runId);
    if (row !== undefined) {
      this.rows.set(runId, {
        ...row,
        leaseEpoch: this.bumpEpoch(row.workspaceId),
        leaseHolder: 'thief',
      });
    }
  }

  expireLease(runId: string): void {
    const row = this.rows.get(runId);
    if (row !== undefined) {
      this.rows.set(runId, {
        ...row,
        leaseExpiresAt: toIso(new Date(this.clock.now().getTime() - 1)),
      });
    }
  }
}

export class InMemoryDreamSourceCursor implements DreamSourceCursor {
  episodes: EpisodeRef[] = [];
  readonly stamped = new Map<string, string>();
  readonly reads: { afterSourceId: string | null; limit: number }[] = [];

  async unconsolidated(
    _tx: Tx,
    input: { workspaceId: string; afterSourceId: string | null; limit: number },
  ): Promise<Result<readonly EpisodeRef[]>> {
    this.reads.push({ afterSourceId: input.afterSourceId, limit: input.limit });
    const after = input.afterSourceId;
    return ok(
      this.episodes
        .filter((episode) => !this.stamped.has(episode.sourceId))
        .filter((episode) => after === null || episode.sourceId > after)
        .sort((a, b) => (a.sourceId < b.sourceId ? -1 : a.sourceId > b.sourceId ? 1 : 0))
        .slice(0, input.limit),
    );
  }

  async markConsolidated(
    _tx: Tx,
    input: { sourceIds: readonly string[]; runId: string; at: Iso8601 },
  ): Promise<Result<void>> {
    for (const id of input.sourceIds) {
      this.stamped.set(id, input.runId);
    }
    return ok(undefined);
  }
}

export class FakeBrainGraphLint implements BrainGraphLintRepository {
  findings: GraphLintFinding[] = [];

  async lint(): Promise<Result<readonly GraphLintFinding[]>> {
    return ok(this.findings);
  }
}

export class InMemoryDreamModelCache implements DreamModelCache {
  readonly entries = new Map<string, unknown>();
  hits = 0;

  async get(key: DreamCacheKey): Promise<Result<unknown>> {
    const found = this.entries.get(canonicalJson(key));
    if (found !== undefined) {
      this.hits += 1;
    }
    return ok(found ?? null);
  }

  async put(key: DreamCacheKey, value: unknown): Promise<Result<void>> {
    this.entries.set(canonicalJson(key), value);
    return ok(undefined);
  }
}

export class ScriptedDreamModels implements DreamModels {
  readonly extractCalls: string[] = [];
  readonly summaryCalls: string[] = [];
  candidatesBySource = new Map<string, readonly CandidateDraft[]>();
  summariesByScope = new Map<string, SummaryDraft>();
  spendUsd = 0;

  async extractCandidates(input: CandidateRequest): Promise<Result<readonly CandidateDraft[]>> {
    this.extractCalls.push(input.episode.sourceId);
    return ok(this.candidatesBySource.get(input.episode.sourceId) ?? []);
  }

  async draftSummary(input: SummaryRequest): Promise<Result<SummaryDraft>> {
    this.summaryCalls.push(input.scope);
    const draft = this.summariesByScope.get(input.scope);
    return draft === undefined ? err(appError('unavailable', 'no scripted summary')) : ok(draft);
  }
}

export class FakeHostConditions implements HostConditions {
  host: HostSnapshot = {
    uptimeSinceWakeMs: 300_000,
    cpuPercent: 10,
    thermal: 'nominal',
    onAc: true,
    batteryPercent: null,
    userIdleMs: 1_800_000,
  };

  async snapshot(): Promise<Result<HostSnapshot>> {
    return ok(this.host);
  }
}

export class FakeContestRecheckReader implements ContestRecheckReader {
  pending: PendingContestRef[] = [];
  holds = true;
  readonly holdChecks: string[] = [];

  async pendingFor(
    _tx: Tx,
    unitIds: readonly string[],
  ): Promise<Result<readonly PendingContestRef[]>> {
    return ok(this.pending.filter((row) => unitIds.includes(row.incumbentUnitId)));
  }

  async incumbentHolds(_tx: Tx, unitId: string): Promise<Result<boolean>> {
    this.holdChecks.push(unitId);
    return ok(this.holds);
  }
}

export class RecordingContestRecheckPort implements ContestRecheckPort {
  readonly calls: { contestId: string; incumbentHolds: boolean }[] = [];
  failWith: ReturnType<typeof appError> | null = null;

  async recordRecheck(
    _ctx: UseCaseContext,
    input: { contestId: string; incumbentHolds: boolean },
  ): Promise<Result<{ state: 'pending' | 'rejected' | 'opened' }>> {
    this.calls.push(input);
    return this.failWith === null ? ok({ state: 'pending' }) : err(this.failWith);
  }
}

export class InMemoryDreamDirtySet implements DreamDirtyStore {
  entries: DirtyEntry[] = [];

  async list(): Promise<Result<readonly DirtyEntry[]>> {
    return ok([...this.entries]);
  }

  async add(_tx: Tx, _workspaceId: string, entries: readonly DirtyEntry[]): Promise<Result<void>> {
    for (const entry of entries) {
      if (!this.has(entry)) {
        this.entries.push(entry);
      }
    }
    return ok(undefined);
  }

  async remove(_tx: Tx, _workspaceId: string, entry: DirtyEntry): Promise<Result<void>> {
    this.entries = this.entries.filter(
      (item) => item.unitId !== entry.unitId || item.reason !== entry.reason,
    );
    return ok(undefined);
  }

  has(entry: DirtyEntry): boolean {
    return this.entries.some(
      (item) => item.unitId === entry.unitId && item.reason === entry.reason,
    );
  }
}

export class FakeDreamUnitReader implements DreamUnitReader {
  units: DreamUnitView[] = [];
  chapterViews: ChapterView[] = [];
  neighboursByKey = new Map<string, NeighbourContext>();

  async activeUnits(): Promise<Result<readonly DreamUnitView[]>> {
    return ok(this.units);
  }

  async neighbours(
    _tx: Tx,
    _workspaceId: string,
    candidate: CandidateDraft,
  ): Promise<Result<NeighbourContext>> {
    return ok(this.neighboursByKey.get(candidate.unitKey) ?? { neighbours: [], neighbourKeys: {} });
  }

  async chapters(): Promise<Result<readonly ChapterView[]>> {
    return ok(this.chapterViews);
  }

  setNeighbour(unitKey: string, neighbour: Neighbour, neighbourKey: string): void {
    this.neighboursByKey.set(unitKey, {
      neighbours: [neighbour],
      neighbourKeys: { [neighbour.unitId]: neighbourKey },
    });
  }
}

export class RecordingMorningTriageSink implements MorningTriageSink {
  readonly written: MorningTriage[] = [];

  async write(_tx: Tx, _workspaceId: string, triage: MorningTriage): Promise<Result<void>> {
    this.written.push(triage);
    return ok(undefined);
  }
}

export class FakeCloudReplicaGate implements CloudReplicaGate {
  on = true;

  async enabled(): Promise<Result<boolean>> {
    return ok(this.on);
  }
}

export class FakeDreamSpendMeter implements DreamSpendMeter {
  usd = 0;

  async spentUsd(): Promise<Result<number>> {
    return ok(this.usd);
  }
}

export class FakeT3ProbeRunner implements T3ProbeRunner {
  readonly calls: { unitId: string; modelProfile: string; unitBodySha256: string }[] = [];
  scoresByUnit = new Map<string, readonly number[]>();
  failFor = new Set<string>();

  async runZeroShot(
    input: Parameters<T3ProbeRunner['runZeroShot']>[0],
  ): Promise<Result<readonly { probeId: string; score: number }[]>> {
    this.calls.push({
      unitId: input.unitId,
      modelProfile: input.modelProfile,
      unitBodySha256: input.unitBodySha256,
    });
    if (this.failFor.has(input.unitId)) {
      return err(appError('unavailable', 'probe runner unavailable'));
    }
    const scores = this.scoresByUnit.get(input.unitId) ?? [];
    return ok(
      input.probes.map((probe, index) => ({ probeId: probe.id, score: scores[index] ?? 0 })),
    );
  }
}

export class InMemoryT3UnitSource implements T3UnitSource {
  units: T3UnitView[] = [];

  async list(
    _tx: Tx,
    _workspaceId: string,
    page: { cursor: string | null; limit: number },
  ): Promise<Result<Page<T3UnitView>>> {
    const start = page.cursor === null ? 0 : Number(page.cursor);
    const items = this.units.slice(start, start + page.limit);
    const next = start + page.limit;
    return ok({ items, nextCursor: next < this.units.length ? String(next) : null });
  }
}

export function t3Unit(id: string, overrides: Partial<T3UnitView> = {}): T3UnitView {
  const probes: readonly T3Probe[] = [1, 2, 3].map((n) => ({
    id: `${id}-p${n}`,
    prompt: `Probe ${n}`,
    expected: `Answer ${n}`,
  }));
  return {
    unitId: id,
    key: `acme/${id}`,
    rev: 1,
    tier: 'T3',
    locked: false,
    body: `Appendix of ${id}.`,
    probes,
    payload: unitPayloadOf(`Appendix of ${id}.`),
    ...overrides,
  };
}

/**
 * Stand-in for the validated proposal pipeline: every candidate is ready unless `verdict` says
 * otherwise, and staged candidates are recorded in order.
 */
export class FakeDreamPipeline {
  readonly prepared: ProposalCandidate[] = [];
  readonly staged: ProposalCandidate[] = [];
  readonly discarded: { originKey: string; reasons: readonly string[] }[] = [];
  readonly submitted: ProposalCandidate[] = [];
  verdict: (candidate: ProposalCandidate) => 'ready' | 'discarded' | 'noop' = () => 'ready';
  submitStatus: SubmitOutcome = { status: 'staged', proposalId: 'p-1', classification: 'ADD' };
  private readonly handles = new WeakMap<PreparedProposal, ProposalCandidate>();

  async prepare(
    _ctx: UseCaseContext,
    candidate: ProposalCandidate,
  ): Promise<Result<PrepareOutcome>> {
    this.prepared.push(candidate);
    const verdict = this.verdict(candidate);
    if (verdict === 'noop') {
      return ok({ status: 'noop' });
    }
    if (verdict === 'discarded') {
      return ok({
        status: 'discarded',
        reasons: ['rejected by the fake'],
        originKey: candidate.origin.key,
        skippedSteps: [],
      });
    }
    const handle = Object.freeze({}) as PreparedProposal;
    this.handles.set(handle, candidate);
    return ok({ status: 'ready', prepared: handle });
  }

  async stageInTx(
    _tx: Tx,
    _ctx: UseCaseContext,
    prepared: PreparedProposal,
  ): Promise<Result<StagedProposal>> {
    const candidate = this.handles.get(prepared);
    if (candidate === undefined) {
      return err(appError('invariant_violated', 'unknown prepared proposal'));
    }
    this.staged.push(candidate);
    return ok({ proposalId: candidate.proposal.id, classification: 'ADD' });
  }

  async discardInTx(
    _tx: Tx,
    _ctx: UseCaseContext,
    input: { originKey: string; reasons: readonly string[] },
  ): Promise<Result<void>> {
    this.discarded.push(input);
    return ok(undefined);
  }

  async submit(_ctx: UseCaseContext, candidate: ProposalCandidate): Promise<Result<SubmitOutcome>> {
    this.submitted.push(candidate);
    return ok(this.submitStatus);
  }
}

export type DreamHarnessOptions = {
  readonly toggles?: Partial<Record<ToggleKey, ToggleMode>>;
  readonly clockStart?: string;
};

export type DreamHarness = {
  readonly ctx: UseCaseContext;
  readonly deps: AppDeps;
  readonly clock: MutableClock;
  readonly uow: InMemoryUnitOfWork;
  readonly events: RecordingEventSink;
  readonly logger: RecordingLogger;
  readonly runs: FakeDreamRunRepository;
  readonly cursor: InMemoryDreamSourceCursor;
  readonly lint: FakeBrainGraphLint;
  readonly cache: InMemoryDreamModelCache;
  readonly models: ScriptedDreamModels;
  readonly host: FakeHostConditions;
  readonly rechecks: FakeContestRecheckReader;
  readonly contestRecheck: RecordingContestRecheckPort;
  readonly dirty: InMemoryDreamDirtySet;
  readonly units: FakeDreamUnitReader;
  readonly triage: RecordingMorningTriageSink;
  readonly cloudReplica: FakeCloudReplicaGate;
  readonly spend: FakeDreamSpendMeter;
  readonly pipeline: FakeDreamPipeline;
  readonly probes: FakeT3ProbeRunner;
  readonly t3Units: InMemoryT3UnitSource;
  readonly core: DreamCoreV2;
  readonly orchestrator: DreamOrchestratorV2;
  readonly retirement: T3RetirementRunner;
  readonly corePorts: DreamCorePorts;
  readonly orchestratorPorts: DreamOrchestratorPorts;
};

export function buildDreamHarness(options: DreamHarnessOptions = {}): DreamHarness {
  const clock = new MutableClock(options.clockStart ?? '2026-03-02T03:00:00.000Z');
  const ids = sequentialIds('dddddddd');
  const uow = new InMemoryUnitOfWork();
  const events = new RecordingEventSink();
  const logger = newRecordingLogger();
  const deps: AppDeps = {
    clock,
    ids,
    uow,
    events,
    toggles: new StaticToggles({ 'dream.enabled': 'on', ...options.toggles }),
    settings: new StaticSettings(),
    logger,
  };
  const runs = new FakeDreamRunRepository(clock, () => ids.next());
  const cursor = new InMemoryDreamSourceCursor();
  const lint = new FakeBrainGraphLint();
  const cache = new InMemoryDreamModelCache();
  const models = new ScriptedDreamModels();
  const host = new FakeHostConditions();
  const rechecks = new FakeContestRecheckReader();
  const contestRecheck = new RecordingContestRecheckPort();
  const dirty = new InMemoryDreamDirtySet();
  const units = new FakeDreamUnitReader();
  const triage = new RecordingMorningTriageSink();
  const cloudReplica = new FakeCloudReplicaGate();
  const spend = new FakeDreamSpendMeter();
  const pipeline = new FakeDreamPipeline();
  const probes = new FakeT3ProbeRunner();
  const t3Units = new InMemoryT3UnitSource();
  const corePorts: DreamCorePorts = {
    units,
    lint,
    dirty,
    cursor,
    cache,
    models,
    rechecks,
    contestRecheck,
    triage,
    modelProfile: 'profile-a',
  };
  const core = new DreamCoreV2(deps, corePorts);
  const orchestratorPorts: DreamOrchestratorPorts = {
    runs,
    cursor,
    host,
    cloudReplica,
    spend,
    pipeline,
  };
  const orchestrator = new DreamOrchestratorV2(deps, orchestratorPorts, core);
  const retirement = new T3RetirementRunner(deps, {
    units: t3Units,
    probes,
    pipeline: pipeline satisfies Pick<ValidatedProposalPipeline, 'submit'>,
  });
  return {
    ctx: testContext(),
    deps,
    clock,
    uow,
    events,
    logger,
    runs,
    cursor,
    lint,
    cache,
    models,
    host,
    rechecks,
    contestRecheck,
    dirty,
    units,
    triage,
    cloudReplica,
    spend,
    pipeline,
    probes,
    t3Units,
    core,
    orchestrator,
    retirement,
    corePorts,
    orchestratorPorts,
  };
}
