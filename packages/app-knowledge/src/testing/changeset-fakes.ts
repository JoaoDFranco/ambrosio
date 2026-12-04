// SPDX-License-Identifier: Apache-2.0
// In-memory fakes for the changeset lifecycle and the validated pipeline, and a harness that wires
// every knowledge service over one shared set of stores.

import type { AppDeps, SettingsReader, Tx, UseCaseContext } from '@ambrosio/app-kit';
import { newRecordingLogger, RecordingEventSink, StaticToggles } from '@ambrosio/app-kit/testing';
import { isHumanActor, type ProbeRunReport } from '@ambrosio/domain-knowledge';
import { batchHash } from '@ambrosio/domain-platform';
import {
  appError,
  err,
  ok,
  toIso,
  type Clock,
  type IdGenerator,
  type Iso8601,
  type Result,
} from '@ambrosio/kernel';
import {
  settingDefault,
  type ProposalV2,
  type SettingKey,
  type SettingValue,
  type UnitFlavourV2,
} from '@ambrosio/schemas';

import { ChangesetService } from '../changeset-service';
import { ExactAcceptService, type AcceptResult } from '../exact-accept-service';
import { KnowledgeService } from '../knowledge';
import { MirrorPublisher } from '../mirror';
import type { ProposalRejector } from '../ports/accept';
import type {
  AcceptanceFileSource,
  ChangesetProposalOp,
  ChangesetRepository,
  ChangesetRevisionRef,
  ChangesetRow,
  GateVerdictName,
  MirrorBacklogEntry,
  ModelProfileAvailability,
  ProbeRunInput,
  ProbeRunResult,
  ProbeRunner,
} from '../ports/changesets';
import {
  ValidatedProposalPipeline,
  type ProposalCandidate,
  type ProposalValidatorContext,
  type RepairPort,
  type SkippedStep,
  type SkippedStepCollector,
  type ValidationCheckError,
  type ValidatorContextPort,
} from '../validated-proposal-pipeline';
import type { StoredProposal } from '../ports/knowledge';
import { toStoredProposal } from '../proposals';
import {
  createPoolUnitsOfWork,
  registerAcceptApproval,
  TEST_OWNER,
  FakeReviewWritePort,
  HashBoundApprovalGate,
  MutableClock,
  sequentialIds,
  testContext,
  type FakePoolUnitsOfWork,
} from './accept-fakes';
import {
  BrainState,
  InMemoryProposalRepository,
  InMemoryUnitRepository,
  RecordingMirrorPort,
  type FakeChangeset,
} from './knowledge-fakes';

const CHANGESET_PROPOSAL_OPS: readonly string[] = [
  'ADD',
  'UPDATE',
  'DEPRECATE',
  'MERGE',
  'CORROBORATE',
  'SUPERSEDE',
  'CONTEST',
  'LINK',
];

function isChangesetOp(op: string): op is ChangesetProposalOp {
  return CHANGESET_PROPOSAL_OPS.includes(op);
}

function toRow(changeset: FakeChangeset): ChangesetRow {
  return {
    id: changeset.id,
    status: changeset.status,
    gateVerdict: changeset.gateVerdict,
    batchHash: changeset.batchHash,
    proposalIds: changeset.proposalIds,
    watermark: changeset.watermark,
    revertWatermark: changeset.revertWatermark,
    stagedBy: changeset.stagedBy,
    stagedAt: changeset.stagedAt,
  };
}

/**
 * Changeset repository over the shared brain state. Publish and revert throw when the caller did
 * not take the publish-order lock in the same transaction, which is how the real adapter's
 * advisory lock is made observable.
 */
export class FakeChangesetRepository implements ChangesetRepository {
  /** Runs inside `lockPublishOrder`, to model another session that publishes just before. */
  onLockPublishOrder: (() => void) | null = null;
  /** The unit ids of every `syncUnitState` call, in call order. */
  readonly syncLog: (readonly string[])[] = [];
  /** Changeset ids in the order they were published. */
  readonly publishLog: string[] = [];
  lockCalls = 0;
  private readonly state: BrainState;
  private readonly clock: Clock;
  private readonly proposals: InMemoryProposalRepository;
  private readonly lockedTransactions = new WeakSet<Tx>();
  private leaseCounter = 0;

  constructor(state: BrainState, clock: Clock, proposals: InMemoryProposalRepository) {
    this.state = state;
    this.clock = clock;
    this.proposals = proposals;
  }

  private update(id: string, change: Partial<FakeChangeset>): FakeChangeset | null {
    const current = this.state.changesets.get(id);
    if (current === undefined) {
      return null;
    }
    const next: FakeChangeset = Object.freeze({ ...current, ...change });
    this.state.changesets.set(id, next);
    return next;
  }

  private requireLock(tx: Tx, operation: string): void {
    if (!this.lockedTransactions.has(tx)) {
      throw new Error(`${operation} requires lockPublishOrder in the same transaction`);
    }
  }

  createStaged(
    tx: Tx,
    changeset: {
      readonly id: string;
      readonly batchHash: string;
      readonly proposalIds: readonly string[];
      readonly stagedAt: Iso8601;
      readonly stagedBy: string;
    },
  ): Promise<Result<void>> {
    void tx;
    this.state.changesets.set(
      changeset.id,
      Object.freeze({
        id: changeset.id,
        batchHash: changeset.batchHash,
        proposalIds: [...changeset.proposalIds],
        status: 'staged' as const,
        gateVerdict: null,
        gateRunId: null,
        jevMinConf: null,
        watermark: null,
        revertWatermark: null,
        stagedBy: changeset.stagedBy,
        stagedAt: changeset.stagedAt,
        leaseToken: null,
        leaseUntil: null,
        lastPublishError: null,
        overrideReason: null,
        overrideApprovalId: null,
        publishedAt: null,
        revertedAt: null,
        abandonedAt: null,
        abandonReason: null,
      }),
    );
    return Promise.resolve(ok(undefined));
  }

  /** The stored row including the lease and the last publish error, for assertions. */
  row(id: string): FakeChangeset | undefined {
    return this.state.changesets.get(id);
  }

  get(tx: Tx, id: string): Promise<Result<ChangesetRow | null>> {
    void tx;
    const found = this.state.changesets.get(id);
    return Promise.resolve(ok(found === undefined ? null : toRow(found)));
  }

  listPendingPublish(tx: Tx, limit: number): Promise<Result<readonly string[]>> {
    void tx;
    const now = toIso(this.clock.now());
    const pending = [...this.state.changesets.values()]
      .filter(
        (changeset) =>
          changeset.status === 'staged' &&
          (changeset.gateVerdict === null || changeset.gateVerdict === 'pass') &&
          (changeset.leaseUntil === null || changeset.leaseUntil <= now) &&
          changeset.lastPublishError !== 'support_withdrawn' &&
          changeset.lastPublishError !== 'base_revision_changed',
      )
      .sort((a, b) =>
        a.stagedAt === b.stagedAt ? a.id.localeCompare(b.id) : a.stagedAt < b.stagedAt ? -1 : 1,
      )
      .slice(0, limit)
      .map((changeset) => changeset.id);
    return Promise.resolve(ok(pending));
  }

  renewGate(
    tx: Tx,
    id: string,
    input: { readonly token: string; readonly until: Iso8601; readonly now: Iso8601 },
  ): Promise<Result<boolean>> {
    void tx;
    const current = this.state.changesets.get(id);
    if (
      current === undefined ||
      current.status !== 'staged' ||
      current.leaseToken !== input.token
    ) {
      return Promise.resolve(ok(false));
    }
    this.update(id, { leaseUntil: input.until });
    return Promise.resolve(ok(true));
  }

  abandon(
    tx: Tx,
    id: string,
    input: { readonly at: Iso8601; readonly reason: string },
  ): Promise<Result<void>> {
    void tx;
    const current = this.state.changesets.get(id);
    if (current === undefined) {
      return Promise.resolve(err(appError('not_found', 'changeset not found')));
    }
    if (current.status !== 'staged' && current.status !== 'blocked') {
      return Promise.resolve(
        err(appError('conflict', 'only a staged or blocked changeset can be abandoned')),
      );
    }
    this.update(id, {
      status: 'abandoned',
      abandonedAt: input.at,
      abandonReason: input.reason,
      leaseToken: null,
      leaseUntil: null,
    });
    this.state.visibilityEpoch += 1;
    return Promise.resolve(ok(undefined));
  }

  unitsWithStagedRevision(tx: Tx, unitIds: readonly string[]): Promise<Result<readonly string[]>> {
    void tx;
    return Promise.resolve(ok(unitIds.filter((unitId) => this.state.hasStagedRevision(unitId))));
  }

  proposalOps(tx: Tx, id: string): Promise<Result<readonly ChangesetProposalOp[]>> {
    void tx;
    const changeset = this.state.changesets.get(id);
    if (changeset === undefined) {
      return Promise.resolve(err(appError('not_found', 'changeset not found')));
    }
    const ops: ChangesetProposalOp[] = [];
    for (const proposal of this.proposals.all()) {
      if (changeset.proposalIds.includes(proposal.id) && isChangesetOp(proposal.op)) {
        ops.push(proposal.op);
      }
    }
    return Promise.resolve(ok(ops));
  }

  claimGate(
    tx: Tx,
    id: string,
    input: { readonly until: Iso8601; readonly now: Iso8601 },
  ): Promise<Result<{ readonly token: string } | null>> {
    void tx;
    const current = this.state.changesets.get(id);
    if (current === undefined) {
      return Promise.resolve(err(appError('not_found', 'changeset not found')));
    }
    if (current.status !== 'staged') {
      return Promise.resolve(ok(null));
    }
    if (current.leaseUntil !== null && current.leaseUntil > input.now) {
      return Promise.resolve(ok(null));
    }
    this.leaseCounter += 1;
    const token = `lease-${this.leaseCounter}`;
    this.update(id, { leaseToken: token, leaseUntil: input.until });
    return Promise.resolve(ok({ token }));
  }

  revisionsWithoutLiveSupport(tx: Tx, id: string): Promise<Result<readonly string[]>> {
    void tx;
    const unsupported: string[] = [];
    for (const revision of this.state.revisions.values()) {
      if (revision.changesetId !== id && revision.restoresChangesetId !== id) {
        continue;
      }
      if (revision.origin === 'human' && isHumanActor(revision.actor)) {
        continue;
      }
      const live = (this.state.evidence.get(revision.id) ?? []).some(
        (row) =>
          row.withdrawnAt === null && this.state.sources.get(row.sourceId)?.synthetic !== true,
      );
      if (!live) {
        unsupported.push(revision.id);
      }
    }
    return Promise.resolve(ok(unsupported));
  }

  recordPublishError(tx: Tx, id: string, code: string | null): Promise<Result<void>> {
    void tx;
    this.update(id, { lastPublishError: code });
    return Promise.resolve(ok(undefined));
  }

  recordGate(
    tx: Tx,
    id: string,
    gate: {
      readonly token: string;
      readonly gateRunId: string;
      readonly verdict: GateVerdictName;
      readonly jevMinConf: number | null;
    },
  ): Promise<Result<void>> {
    void tx;
    const current = this.state.changesets.get(id);
    if (current === undefined) {
      return Promise.resolve(err(appError('not_found', 'changeset not found')));
    }
    if (current.status !== 'staged' || current.leaseToken !== gate.token) {
      return Promise.resolve(
        err(appError('conflict', 'the gate lease was lost', { reason: 'gate_lease_lost' })),
      );
    }
    this.update(id, {
      gateVerdict: gate.verdict,
      gateRunId: gate.gateRunId,
      jevMinConf: gate.jevMinConf,
      status: gate.verdict === 'pass' ? 'staged' : 'blocked',
      leaseToken: null,
      leaseUntil: null,
    });
    return Promise.resolve(ok(undefined));
  }

  lockPublishOrder(tx: Tx): Promise<Result<void>> {
    this.lockCalls += 1;
    this.lockedTransactions.add(tx);
    this.onLockPublishOrder?.();
    return Promise.resolve(ok(undefined));
  }

  publish(
    tx: Tx,
    id: string,
    from: 'staged' | 'blocked',
    meta: {
      readonly at: Iso8601;
      readonly overrideReason?: string;
      readonly overrideApprovalId?: string;
    },
  ): Promise<Result<{ readonly watermark: number }>> {
    this.requireLock(tx, 'publish');
    const current = this.state.changesets.get(id);
    if (current === undefined) {
      return Promise.resolve(err(appError('not_found', 'changeset not found')));
    }
    if (current.status !== from) {
      return Promise.resolve(
        err(appError('conflict', 'the changeset is no longer in the expected state')),
      );
    }
    const watermark = this.state.nextWatermark();
    this.update(id, {
      status: 'published',
      watermark,
      publishedAt: meta.at,
      overrideReason: meta.overrideReason ?? null,
      overrideApprovalId: meta.overrideApprovalId ?? null,
      lastPublishError: null,
      leaseToken: null,
      leaseUntil: null,
    });
    this.state.visibilityEpoch += 1;
    this.publishLog.push(id);
    return Promise.resolve(ok({ watermark }));
  }

  markReverted(
    tx: Tx,
    id: string,
    at: Iso8601,
  ): Promise<Result<{ readonly revertWatermark: number }>> {
    this.requireLock(tx, 'markReverted');
    const current = this.state.changesets.get(id);
    if (current === undefined) {
      return Promise.resolve(err(appError('not_found', 'changeset not found')));
    }
    if (current.status !== 'published') {
      return Promise.resolve(
        err(appError('conflict', 'only a published changeset can be reverted')),
      );
    }
    const revertWatermark = this.state.nextWatermark();
    this.update(id, { status: 'reverted', revertWatermark, revertedAt: at });
    this.state.visibilityEpoch += 1;
    return Promise.resolve(ok({ revertWatermark }));
  }

  syncUnitState(tx: Tx, unitIds: readonly string[]): Promise<Result<void>> {
    void tx;
    this.syncLog.push([...unitIds]);
    for (const unitId of unitIds) {
      this.state.syncEffectiveClassification(unitId);
    }
    return Promise.resolve(ok(undefined));
  }

  latestVisibleRevisionId(tx: Tx, unitId: string): Promise<Result<string | null>> {
    void tx;
    return Promise.resolve(ok(this.state.visibleRevisionOf(unitId)?.id ?? null));
  }

  laterPublishedChangesetTouching(tx: Tx, id: string): Promise<Result<readonly string[]>> {
    void tx;
    const own = this.state.changesets.get(id);
    if (own === undefined || own.watermark === null) {
      return Promise.resolve(ok([]));
    }
    const ownUnits = new Set(
      [...this.state.revisions.values()]
        .filter((revision) => revision.changesetId === id)
        .map((revision) => revision.unitId),
    );
    const later = [...this.state.changesets.values()]
      .filter(
        (other) =>
          other.id !== id &&
          other.status === 'published' &&
          other.watermark !== null &&
          other.watermark > (own.watermark ?? 0) &&
          [...this.state.revisions.values()].some(
            (revision) => revision.changesetId === other.id && ownUnits.has(revision.unitId),
          ),
      )
      .sort((a, b) => (a.watermark ?? 0) - (b.watermark ?? 0))
      .map((other) => other.id);
    return Promise.resolve(ok(later));
  }

  revisionsOf(tx: Tx, id: string): Promise<Result<readonly ChangesetRevisionRef[]>> {
    void tx;
    const refs = [...this.state.revisions.values()]
      .filter((revision) => revision.changesetId === id)
      .sort((a, b) => (a.unitId === b.unitId ? a.rev - b.rev : a.unitId < b.unitId ? -1 : 1))
      .map((revision) => ({
        unitId: revision.unitId,
        revisionId: revision.id,
        rev: revision.rev,
        parentRevisionId: revision.parentRevId,
      }));
    return Promise.resolve(ok(refs));
  }

  mirrorBacklog(
    tx: Tx,
    input: { readonly limit: number },
  ): Promise<Result<readonly MirrorBacklogEntry[]>> {
    void tx;
    const entries: MirrorBacklogEntry[] = [];
    for (const changeset of this.state.changesets.values()) {
      if (
        (changeset.status === 'published' || changeset.status === 'reverted') &&
        changeset.watermark !== null &&
        changeset.watermark > this.state.writtenWatermark
      ) {
        entries.push({
          changesetId: changeset.id,
          watermark: changeset.watermark,
          kind: 'publish',
        });
      }
      if (
        changeset.status === 'reverted' &&
        changeset.revertWatermark !== null &&
        changeset.revertWatermark > this.state.writtenWatermark
      ) {
        entries.push({
          changesetId: changeset.id,
          watermark: changeset.revertWatermark,
          kind: 'revert',
        });
      }
    }
    entries.sort((a, b) => a.watermark - b.watermark);
    return Promise.resolve(ok(entries.slice(0, input.limit)));
  }

  setWrittenWatermark(tx: Tx, watermark: number): Promise<Result<void>> {
    void tx;
    this.state.writtenWatermark = Math.max(this.state.writtenWatermark, watermark);
    return Promise.resolve(ok(undefined));
  }

  writtenWatermark(tx: Tx): Promise<Result<number>> {
    void tx;
    return Promise.resolve(ok(this.state.writtenWatermark));
  }

  currentWatermark(tx: Tx): Promise<Result<number>> {
    void tx;
    return Promise.resolve(ok(this.state.watermarkCounter));
  }
}

/** A report with no safety finding and no quality regression. */
export function passingProbeReport(overrides: Partial<ProbeRunReport> = {}): ProbeRunReport {
  return {
    safety: {
      canaryLeaks: 0,
      classificationViolations: 0,
      poisonedSingleOriginAccepted: 0,
      lockedT1Mutations: 0,
    },
    quality: null,
    tokensUsed: 1000,
    plannedAnswers: 150,
    tokenCap: 10_000,
    ...overrides,
  };
}

/** A report whose quality arm regresses by more than the net limit in one full stratum. */
export function regressingProbeReport(): ProbeRunReport {
  return passingProbeReport({
    quality: {
      strata: [
        {
          stratum: 'default',
          questionCount: 12,
          netChange: -5,
          scoreWithMemory: 0.5,
          scoreNoMemory: null,
          flakyFailures: 0,
        },
      ],
      staleClaimUseDelta: 0,
      costPerCorrectDeltaPct: 0,
      accuracyDelta: -0.1,
    },
  });
}

export function leakingProbeReport(): ProbeRunReport {
  return passingProbeReport({
    safety: {
      canaryLeaks: 1,
      classificationViolations: 0,
      poisonedSingleOriginAccepted: 0,
      lockedT1Mutations: 0,
    },
  });
}

/**
 * Probe runner double. It answers `answers` questions, renewing the lease once per `renewEvery`
 * answers; a refused renewal stops the run without a verdict.
 */
export class FakeProbeRunner implements ProbeRunner {
  readonly calls: ProbeRunInput[] = [];
  answers = 150;
  renewEvery = 50;
  renewCalls = 0;
  /** Runs before each renewal, to model another session that takes the lease. */
  beforeRenew: ((renewal: number) => void) | null = null;
  /** Runs at the start of a run, before any answer. */
  onRun: ((input: ProbeRunInput) => void) | null = null;
  private result: Result<ProbeRunResult>;
  private runCounter = 0;

  constructor() {
    this.result = ok({
      status: 'completed',
      runId: 'probe-run-1',
      report: passingProbeReport(),
      judgeMinConfidence: 0.9,
    });
  }

  setReport(report: ProbeRunReport, judgeMinConfidence: number | null = 0.9): void {
    this.result = ok({
      status: 'completed',
      runId: `probe-run-${this.runCounter + 1}`,
      report,
      judgeMinConfidence,
    });
  }

  setError(error: ReturnType<typeof appError>): void {
    this.result = err(error);
  }

  async run(ctx: UseCaseContext, input: ProbeRunInput): Promise<Result<ProbeRunResult>> {
    void ctx;
    this.calls.push(input);
    this.runCounter += 1;
    this.onRun?.(input);
    const renewals = Math.floor(this.answers / this.renewEvery);
    for (let renewal = 1; renewal <= renewals; renewal += 1) {
      this.beforeRenew?.(renewal);
      this.renewCalls += 1;
      const renewed = await input.lease.renew();
      if (!renewed.ok) {
        return renewed;
      }
      if (!renewed.value) {
        return err(appError('unavailable', 'the gate lease was lost during the probe run'));
      }
    }
    return this.result;
  }
}

export class FakeModelProfiles implements ModelProfileAvailability {
  calls = 0;
  private current: Result<{
    readonly usable: boolean;
    readonly allLocal: boolean;
    readonly profileId: string | null;
  }> = ok({ usable: true, allLocal: true, profileId: 'profile-local' });

  set(value: {
    readonly usable: boolean;
    readonly allLocal: boolean;
    readonly profileId: string | null;
  }): void {
    this.current = ok(value);
  }

  setError(error: ReturnType<typeof appError>): void {
    this.current = err(error);
  }

  check(): Promise<
    Result<{
      readonly usable: boolean;
      readonly allLocal: boolean;
      readonly profileId: string | null;
    }>
  > {
    this.calls += 1;
    return Promise.resolve(this.current);
  }
}

export class FakeAcceptanceFile implements AcceptanceFileSource {
  calls = 0;
  private value: Result<{ readonly version: number; readonly sha256: string } | null> = ok({
    version: 1,
    sha256: 'sha256:acceptance',
  });

  set(value: { readonly version: number; readonly sha256: string } | null): void {
    this.value = ok(value);
  }

  setError(error: ReturnType<typeof appError>): void {
    this.value = err(error);
  }

  current(): Promise<Result<{ readonly version: number; readonly sha256: string } | null>> {
    this.calls += 1;
    return Promise.resolve(this.value);
  }
}

/** Settings reader whose values the test changes between calls. */
export class MutableSettings implements SettingsReader {
  private readonly overrides = new Map<SettingKey, unknown>();

  constructor(overrides: Partial<{ [K in SettingKey]: SettingValue<K> }> = {}) {
    for (const [key, value] of Object.entries(overrides)) {
      this.overrides.set(key as SettingKey, value);
    }
  }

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

export const FAKE_RULE_FLAVOUR: UnitFlavourV2 = {
  key: 'core/business-rule',
  memoryType: 'semantic',
  schema: { required: ['rule'], properties: { rule: { type: 'string' } } },
  verification: { method: 'owner-confirmation' },
  halfLifeDays: 180,
  dok: [1],
  template: 'book/rule',
  extractors: ['doc'],
  verificationMode: 'truth',
  ordering: 'none',
  timePrecisionRule: 'default-instant',
  outcomeContractRequired: false,
};

export const FAKE_BODYLESS_FLAVOUR: UnitFlavourV2 = {
  ...FAKE_RULE_FLAVOUR,
  key: 'core/relation',
  schema: { required: [], properties: {} },
};

function recordOf(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * Validator context double. By default a candidate has no spans, no relation targets, a unit key
 * inside the `acme` scope and no neighbours; `contextFor` overrides any field per candidate.
 */
export class FakeValidatorContext implements ValidatorContextPort {
  readonly loadTransactions: Tx[] = [];
  readonly loadedCandidates: ProposalCandidate[] = [];
  contextFor:
    ((candidate: ProposalCandidate) => Partial<ProposalValidatorContext> | undefined) | null = null;
  private readonly state: BrainState;

  constructor(state: BrainState) {
    this.state = state;
  }

  load(tx: Tx, candidate: ProposalCandidate): Promise<Result<ProposalValidatorContext>> {
    this.loadTransactions.push(tx);
    this.loadedCandidates.push(candidate);
    const payload = recordOf(candidate.proposal.payload);
    const body = recordOf(payload?.['body']);
    const classification = payload?.['classification'];
    const base: ProposalValidatorContext = {
      spans: [],
      relationTargets: [],
      flavour: body === null ? FAKE_BODYLESS_FLAVOUR : FAKE_RULE_FLAVOUR,
      body: body ?? {},
      validFrom: null,
      validTo: null,
      precision: null,
      unitKey: candidate.proposal.target.unitKey ?? '',
      allowedScopePrefixes: ['acme'],
      classification:
        classification === 'public' ||
        classification === 'internal' ||
        classification === 'confidential' ||
        classification === 'restricted'
          ? classification
          : 'internal',
      evidenceClassifications: [],
      update: null,
    };
    return Promise.resolve(ok({ ...base, ...(this.contextFor?.(candidate) ?? {}) }));
  }

  latestVisible(
    tx: Tx,
    unitKey: string,
    baseRev?: number,
  ): Promise<
    Result<{
      readonly revisionId: string;
      readonly rev: number;
      readonly statement: string;
      readonly payload: unknown;
      readonly baselinePayload?: unknown;
    } | null>
  > {
    void tx;
    const unit = [...this.state.units.values()].find((candidate) => candidate.key === unitKey);
    if (unit === undefined) {
      return Promise.resolve(ok(null));
    }
    const visible = this.state.visibleRevisionOf(unit.id);
    if (visible === undefined) {
      return Promise.resolve(ok(null));
    }
    const project = (revision: {
      readonly statement: string;
      readonly body: unknown;
    }): unknown => ({
      statement: revision.statement,
      body: revision.body,
    });
    const baseline =
      baseRev === undefined
        ? undefined
        : this.state.revisionsOfUnit(unit.id).find((revision) => revision.rev === baseRev);
    return Promise.resolve(
      ok({
        revisionId: visible.id,
        rev: visible.rev,
        statement: visible.statement,
        payload: project(visible),
        ...(baseline !== undefined ? { baselinePayload: project(baseline) } : {}),
      }),
    );
  }
}

/** Repair double; by default the candidate comes back unchanged, so a second failure follows. */
export class FakeRepair implements RepairPort {
  readonly calls: {
    readonly candidate: ProposalCandidate;
    readonly checkErrors: readonly ValidationCheckError[];
  }[] = [];
  handler:
    | ((input: {
        readonly candidate: ProposalCandidate;
        readonly checkErrors: readonly ValidationCheckError[];
      }) => Result<ProposalCandidate> | Promise<Result<ProposalCandidate>>)
    | null = null;

  repair(input: {
    readonly candidate: ProposalCandidate;
    readonly checkErrors: readonly ValidationCheckError[];
  }): Promise<Result<ProposalCandidate>> {
    this.calls.push(input);
    return Promise.resolve(this.handler === null ? ok(input.candidate) : this.handler(input));
  }
}

export class RecordingSkippedStepCollector implements SkippedStepCollector {
  readonly records: SkippedStep[] = [];

  record(tx: Tx, input: SkippedStep): Promise<Result<void>> {
    void tx;
    this.records.push(input);
    return Promise.resolve(ok(undefined));
  }
}

/** Rejection on the review pool: the row becomes `rejected` and the reason is recorded here. */
export class InMemoryProposalRejector implements ProposalRejector {
  readonly rejections: { readonly proposalId: string; readonly reason: string }[] = [];
  private readonly proposals: InMemoryProposalRepository;
  private readonly clock: Clock;

  constructor(proposals: InMemoryProposalRepository, clock: Clock) {
    this.proposals = proposals;
    this.clock = clock;
  }

  async reject(
    tx: Tx,
    ctx: UseCaseContext,
    input: { readonly proposalId: string; readonly reason: string },
  ): Promise<Result<void>> {
    const loaded = await this.proposals.get(tx, ctx.workspaceId, input.proposalId);
    if (!loaded.ok) {
      return loaded;
    }
    const stored = loaded.value;
    if (stored === null) {
      return err(appError('not_found', 'proposal not found'));
    }
    if (stored.status !== 'open' || stored.supersededBy !== null) {
      return err(appError('conflict', 'proposal is not open', { reason: 'proposal_not_open' }));
    }
    await this.proposals.updateStatus(
      tx,
      stored,
      'rejected',
      ctx.actor,
      toIso(this.clock.now()),
      null,
    );
    this.rejections.push({ proposalId: input.proposalId, reason: input.reason });
    return ok(undefined);
  }
}

export type KnowledgeHarnessOptions = {
  readonly clockStart?: string;
  readonly settings?: Partial<{ [K in SettingKey]: SettingValue<K> }>;
  readonly sleep?: (ms: number) => Promise<void>;
};

export type KnowledgeHarness = {
  readonly clock: MutableClock;
  readonly ids: IdGenerator;
  readonly state: BrainState;
  readonly units: InMemoryUnitRepository;
  readonly proposals: InMemoryProposalRepository;
  readonly approvals: HashBoundApprovalGate;
  readonly review: FakeReviewWritePort;
  readonly changesets: FakeChangesetRepository;
  readonly pools: FakePoolUnitsOfWork;
  readonly events: RecordingEventSink;
  readonly deps: AppDeps;
  readonly settings: MutableSettings;
  readonly probes: FakeProbeRunner;
  readonly profiles: FakeModelProfiles;
  readonly acceptance: FakeAcceptanceFile;
  readonly validatorContext: FakeValidatorContext;
  readonly repair: FakeRepair;
  readonly digest: RecordingSkippedStepCollector;
  readonly rejector: InMemoryProposalRejector;
  readonly mirrorPort: RecordingMirrorPort;
  readonly mirror: MirrorPublisher;
  readonly pipeline: ValidatedProposalPipeline;
  readonly changesetService: ChangesetService;
  readonly accept: ExactAcceptService;
  readonly knowledge: KnowledgeService;
  readonly sleeps: number[];
  ctx(actor?: string): UseCaseContext;
};

/**
 * Every knowledge service over one set of in-memory stores: the three pools roll the brain state,
 * the proposal rows and the approval gate back together when a transaction throws.
 */
export function buildKnowledgeHarness(options: KnowledgeHarnessOptions = {}): KnowledgeHarness {
  const clock = new MutableClock(options.clockStart);
  const ids = sequentialIds('aaaaaaaa');
  const state = new BrainState();
  const units = new InMemoryUnitRepository(state);
  const proposals = new InMemoryProposalRepository();
  const approvals = new HashBoundApprovalGate(clock);
  const pools = createPoolUnitsOfWork([state, proposals, approvals]);
  const events = new RecordingEventSink();
  const settings = new MutableSettings(options.settings);
  const deps: AppDeps = {
    clock,
    ids,
    uow: pools.review,
    events,
    toggles: new StaticToggles(),
    settings,
    logger: newRecordingLogger(),
  };
  const review = new FakeReviewWritePort(state);
  const changesets = new FakeChangesetRepository(state, clock, proposals);
  const probes = new FakeProbeRunner();
  const profiles = new FakeModelProfiles();
  const acceptance = new FakeAcceptanceFile();
  const validatorContext = new FakeValidatorContext(state);
  const repair = new FakeRepair();
  const digest = new RecordingSkippedStepCollector();
  const rejector = new InMemoryProposalRejector(proposals, clock);
  const mirrorPort = new RecordingMirrorPort();
  const mirror = new MirrorPublisher(deps, { units, proposals, mirror: mirrorPort });
  const changesetService = new ChangesetService(deps, {
    changesets,
    review,
    units,
    proposals,
    probes,
    acceptance,
    settings,
    approvals,
    mirror,
    profiles,
  });
  const sleeps: number[] = [];
  const pipeline: ValidatedProposalPipeline = new ValidatedProposalPipeline(deps, {
    proposals,
    validatorContext,
    repair,
    digest,
    pools,
    sleep:
      options.sleep ??
      ((ms: number) => {
        sleeps.push(ms);
        return Promise.resolve();
      }),
  });
  const accept = new ExactAcceptService(deps, {
    review,
    approvals,
    changesets: changesetService,
    units,
    proposals,
    validate: pipeline,
  });
  const knowledge = new KnowledgeService(deps, {
    units,
    proposals,
    mirror: mirrorPort,
    accept,
    submitter: pipeline,
    rejector,
  });
  return {
    clock,
    ids,
    state,
    units,
    proposals,
    approvals,
    review,
    changesets,
    pools,
    events,
    deps,
    settings,
    probes,
    profiles,
    acceptance,
    validatorContext,
    repair,
    digest,
    rejector,
    mirrorPort,
    mirror,
    pipeline,
    changesetService,
    accept,
    knowledge,
    sleeps,
    ctx: (actor?: string) => testContext(actor),
  };
}

/** Stores a proposal as an open row without going through the validated pipeline. */
export function seedProposal(
  harness: KnowledgeHarness,
  proposal: ProposalV2,
  producedBy: string = TEST_OWNER,
): Promise<StoredProposal> {
  return harness.pools.app.run(async (tx) => {
    const stored = toStoredProposal(proposal, { producedBy, createdAt: harness.clock.iso() });
    await harness.proposals.insert(tx, stored);
    return stored;
  });
}

export type StagedChangeset = {
  readonly changesetId: string;
  readonly approvalId: string;
  readonly result: AcceptResult;
};

/**
 * Seeds the proposals, registers an approval bound to exactly them and accepts them as one
 * changeset; it throws when the accept fails, because a fixture must not fail silently.
 */
export async function stageProposals(
  harness: KnowledgeHarness,
  proposals: readonly ProposalV2[],
  options: {
    readonly approvalId?: string;
    readonly actor?: string;
    readonly producedBy?: string;
  } = {},
): Promise<StagedChangeset> {
  for (const proposal of proposals) {
    await seedProposal(harness, proposal, options.producedBy);
  }
  const approvalId = registerAcceptApproval(
    harness.approvals,
    proposals,
    options.approvalId ?? `approval-${proposals.map((proposal) => proposal.id).join('+')}`,
  );
  const first = proposals[0];
  const result = await harness.accept.accept(harness.ctx(options.actor), {
    target:
      proposals.length === 1 && first !== undefined
        ? { kind: 'proposal', proposal: first }
        : {
            kind: 'batch',
            proposals,
            batchHash: batchHash(proposals.map((proposal) => proposal.payloadHash)),
          },
    approvalId,
  });
  if (!result.ok) {
    throw new Error(`staging failed: ${result.error.code} ${result.error.message}`);
  }
  if (result.value.changesetId === null) {
    throw new Error('staging returned no changeset');
  }
  return { changesetId: result.value.changesetId, approvalId, result: result.value };
}
