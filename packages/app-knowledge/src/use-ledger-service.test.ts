// SPDX-License-Identifier: Apache-2.0
import type { AppDeps, Tx, UseCaseContext } from '@ambrosio/app-kit';
import {
  InMemoryUnitOfWork,
  RecordingEventSink,
  StaticSettings,
  StaticToggles,
  newRecordingLogger,
} from '@ambrosio/app-kit/testing';
import { ok, type Iso8601, type Result } from '@ambrosio/kernel';
import type { ProposalV2 } from '@ambrosio/schemas';
import { describe, expect, it } from 'vitest';

import type {
  OutcomeUnitInfo,
  OutcomeStateWriter,
  OutcomeUnitCatalog,
  RunProof,
  RunProofReader,
  UseLedgerProposalStager,
  UseLedgerRepository,
  UseLedgerRowV2,
  VerifiedStampWriter,
} from './ports/use-ledger';
import type { PathActivityReader } from './ports/calibration';
import {
  BrainState,
  InMemoryUnitRepository,
  MutableClock,
  seedAcceptedUnit,
  sequentialIds,
  testContext,
  testUuid,
} from './testing';
import { NON_OUTCOME_SIGNAL_KINDS, UseLedgerService } from './use-ledger-service';

const NOW = '2026-03-01T12:00:00.000Z';
const SHA = 'a'.repeat(40);
const UNIT = testUuid(1);
const WORK_ITEM = testUuid(2);
const OTHER_WORK_ITEM = testUuid(3);
const RUN = testUuid(4);
const OTHER_RUN = testUuid(5);

class FakeLedger implements UseLedgerRepository {
  readonly rows: UseLedgerRowV2[] = [];
  insertCalls = 0;

  insertIfAbsent(_tx: Tx, row: UseLedgerRowV2): Promise<Result<{ inserted: boolean }>> {
    this.insertCalls += 1;
    const exists = this.rows.some(
      (entry) => entry.unitId === row.unitId && entry.workItemId === row.workItemId,
    );
    if (!exists) {
      this.rows.push(row);
    }
    return Promise.resolve(ok({ inserted: !exists }));
  }

  passesWithin(_tx: Tx, unitId: string, sinceIso: Iso8601): Promise<Result<number>> {
    return Promise.resolve(
      ok(
        this.rows.filter((row) => row.unitId === unitId && row.passed && row.recordedAt >= sinceIso)
          .length,
      ),
    );
  }
}

class FakeStamps implements VerifiedStampWriter {
  readonly stamps: { unitId: string; at: string; runId: string; checkKind: string }[] = [];

  stampLastVerified(
    _tx: Tx,
    unitId: string,
    at: Iso8601,
    proof: { runId: string; checkKind: string },
  ): Promise<Result<void>> {
    this.stamps.push({ unitId, at, runId: proof.runId, checkKind: proof.checkKind });
    return Promise.resolve(ok(undefined));
  }
}

class FakeRuns implements RunProofReader {
  readonly proofs = new Map<string, RunProof>();

  proofFor(_tx: Tx, runId: string, stepId: string): Promise<Result<RunProof | null>> {
    return Promise.resolve(ok(this.proofs.get(`${runId}:${stepId}`) ?? null));
  }
}

class FakeCatalog implements OutcomeUnitCatalog {
  units: OutcomeUnitInfo[] = [];

  find(_tx: Tx, _ctx: UseCaseContext, unitId: string): Promise<Result<OutcomeUnitInfo | null>> {
    return Promise.resolve(ok(this.units.find((unit) => unit.unitId === unitId) ?? null));
  }

  listOutcomeUnits(): Promise<Result<readonly OutcomeUnitInfo[]>> {
    return Promise.resolve(ok(this.units));
  }
}

class FakeReview implements OutcomeStateWriter {
  readonly marks: { unitId: string; state: string }[] = [];
  readonly catalog: FakeCatalog;

  constructor(catalog: FakeCatalog) {
    this.catalog = catalog;
  }

  markState(
    _tx: Tx,
    _ctx: UseCaseContext,
    input: { unitId: string; state: 'disputed' | 'stale' },
  ): Promise<Result<void>> {
    this.marks.push({ unitId: input.unitId, state: input.state });
    this.catalog.units = this.catalog.units.map((unit) =>
      unit.unitId === input.unitId
        ? {
            ...unit,
            state: input.state,
          }
        : unit,
    );
    return Promise.resolve(ok(undefined));
  }
}

class FakePipeline implements UseLedgerProposalStager {
  readonly proposals: ProposalV2[] = [];
  discard = false;

  stageDerivedInTx(
    _tx: Tx,
    _ctx: UseCaseContext,
    input: { proposal: ProposalV2; originKey: string },
  ): ReturnType<UseLedgerProposalStager['stageDerivedInTx']> {
    if (this.discard) {
      return Promise.resolve(ok({ status: 'discarded', reasons: ['quote does not match'] }));
    }
    this.proposals.push(input.proposal);
    return Promise.resolve(ok({ status: 'staged', proposalId: input.proposal.id }));
  }
}

class FakeActivity implements PathActivityReader {
  readonly requests: unknown[] = [];
  counts = { repoMedianCommits28d: 10, anchoredPathCommits28d: 10 };

  commits28d(input: {
    repo: string;
    paths: readonly string[];
    sinceIso: Iso8601;
  }): ReturnType<PathActivityReader['commits28d']> {
    this.requests.push(input);
    return Promise.resolve(ok(this.counts));
  }
}

function outcomeUnit(overrides: Partial<OutcomeUnitInfo> = {}): OutcomeUnitInfo {
  return {
    unitId: UNIT,
    flavour: 'runbook-step',
    verificationMode: 'outcome',
    state: 'current',
    flavourHalfLifeDays: 30,
    repo: null,
    anchoredPaths: [],
    ...overrides,
  };
}

function proof(overrides: Partial<RunProof> = {}): RunProof {
  return {
    executed: true,
    checkKind: 'ci',
    passed: true,
    sha: SHA,
    workItemId: WORK_ITEM,
    ...overrides,
  };
}

function build() {
  const state = new BrainState();
  seedAcceptedUnit(state, { id: UNIT, key: 'runbook/deploy' });
  const uow = new InMemoryUnitOfWork();
  const clock = new MutableClock(NOW);
  const deps: AppDeps = {
    clock,
    ids: sequentialIds(),
    uow,
    events: new RecordingEventSink(),
    toggles: new StaticToggles(),
    settings: new StaticSettings(),
    logger: newRecordingLogger(),
  };
  const ledger = new FakeLedger();
  const stamps = new FakeStamps();
  const runs = new FakeRuns();
  const catalog = new FakeCatalog();
  catalog.units = [outcomeUnit()];
  const review = new FakeReview(catalog);
  const pipeline = new FakePipeline();
  const activity = new FakeActivity();
  const service = new UseLedgerService(deps, {
    ledger,
    stamps,
    runs,
    catalog,
    units: new InMemoryUnitRepository(state),
    review,
    activity,
    pipeline,
  });
  runs.proofs.set(`${RUN}:step-1`, proof());
  return { service, ledger, stamps, runs, catalog, review, pipeline, activity, uow, clock };
}

const ctx = testContext();
const input = {
  unitId: UNIT,
  workItemId: WORK_ITEM,
  runId: RUN,
  stepId: 'step-1',
  citedInOutput: true,
};

describe('UseLedgerService', () => {
  it('records an independent pass once and stamps the unit', async () => {
    const h = build();
    const first = await h.service.recordOutcomeUse(ctx, input);
    expect(first).toEqual({ ok: true, value: { recorded: true, transition: null } });
    expect(h.ledger.rows).toHaveLength(1);
    expect(h.stamps.stamps).toEqual([{ unitId: UNIT, at: NOW, runId: RUN, checkKind: 'ci' }]);

    h.runs.proofs.set(`${OTHER_RUN}:step-1`, proof());
    const second = await h.service.recordOutcomeUse(ctx, { ...input, runId: OTHER_RUN });
    expect(second).toEqual({
      ok: true,
      value: { recorded: false, reason: 'already_recorded_for_work_item' },
    });
    expect(h.ledger.rows).toHaveLength(1);
    expect(h.stamps.stamps).toHaveLength(1);
  });

  it('stores a row that names no person', async () => {
    const h = build();
    await h.service.recordOutcomeUse(ctx, input);
    expect(Object.keys(h.ledger.rows[0] ?? {}).sort()).toEqual([
      'checkKind',
      'passed',
      'recordedAt',
      'runId',
      'sha',
      'unitId',
      'workItemId',
    ]);
  });

  it('disputes the unit and stages a repair proposal when the check fails', async () => {
    const h = build();
    h.runs.proofs.set(`${RUN}:step-1`, proof({ passed: false, checkKind: 'test' }));
    const result = await h.service.recordOutcomeUse(ctx, input);
    expect(result).toEqual({ ok: true, value: { recorded: true, transition: 'disputed' } });
    expect(h.review.marks).toEqual([{ unitId: UNIT, state: 'disputed' }]);
    expect(h.pipeline.proposals).toHaveLength(1);
    expect(h.pipeline.proposals[0]?.target.unitId).toBe(UNIT);
    expect(h.pipeline.proposals[0]?.authorityClass).toBe('synthetic');
    expect(h.pipeline.proposals[0]?.flags).toContain('[CHECK FAILED]');
    expect(h.stamps.stamps).toHaveLength(0);
  });

  it('disputes when a later failing check reuses a work item that already passed', async () => {
    const h = build();
    const first = await h.service.recordOutcomeUse(ctx, input);
    expect(first).toEqual({ ok: true, value: { recorded: true, transition: null } });
    h.runs.proofs.set(`${RUN}:step-1`, proof({ passed: false, checkKind: 'test' }));
    const second = await h.service.recordOutcomeUse(ctx, input);
    expect(second).toEqual({
      ok: true,
      value: { recorded: false, reason: 'already_recorded_for_work_item', transition: 'disputed' },
    });
    expect(h.review.marks).toEqual([{ unitId: UNIT, state: 'disputed' }]);
    expect(h.pipeline.proposals).toHaveLength(1);
  });

  it('does not repeat the dispute for a work item that already has a row', async () => {
    const h = build();
    h.runs.proofs.set(`${RUN}:step-1`, proof({ passed: false }));
    await h.service.recordOutcomeUse(ctx, input);
    await h.service.recordOutcomeUse(ctx, input);
    expect(h.review.marks).toHaveLength(1);
    expect(h.pipeline.proposals).toHaveLength(1);
  });

  it('fails and writes nothing durable when the repair proposal is discarded', async () => {
    const h = build();
    h.runs.proofs.set(`${RUN}:step-1`, proof({ passed: false }));
    h.pipeline.discard = true;
    const result = await h.service.recordOutcomeUse(ctx, input);
    expect(result.ok).toBe(false);
    expect(h.uow.rollbacks).toBe(1);
  });

  it.each([
    [
      'the flavour is not outcome verified',
      { verificationMode: 'truth' as const },
      {},
      true,
      'flavour_not_outcome_verified',
    ],
    ['the unit was not cited in the step output', {}, {}, false, 'not_cited_in_step_output'],
    ['the run did not execute', {}, { executed: false }, true, 'no_execution_proof'],
    ['no independent check ran', {}, { checkKind: null }, true, 'no_independent_check'],
    ['the check has no verdict yet', {}, { passed: null }, true, 'check_not_finished'],
    [
      'the proof belongs to another work item',
      {},
      { workItemId: OTHER_WORK_ITEM },
      true,
      'proof_belongs_to_another_work_item',
    ],
  ])('records nothing when %s', async (_title, unit, runOverride, cited, reason) => {
    const h = build();
    h.catalog.units = [outcomeUnit(unit)];
    h.runs.proofs.set(`${RUN}:step-1`, proof(runOverride));
    const result = await h.service.recordOutcomeUse(ctx, { ...input, citedInOutput: cited });
    expect(result).toEqual({ ok: true, value: { recorded: false, reason } });
    expect(h.ledger.insertCalls).toBe(0);
    expect(h.stamps.stamps).toHaveLength(0);
    expect(h.review.marks).toHaveLength(0);
  });

  it('records nothing when the run has no proof at all', async () => {
    const h = build();
    h.runs.proofs.clear();
    const result = await h.service.recordOutcomeUse(ctx, input);
    expect(result).toEqual({ ok: true, value: { recorded: false, reason: 'no_execution_proof' } });
    expect(h.ledger.insertCalls).toBe(0);
  });

  it('leaves evidence, the ledger and the stamp byte-identical after 100 non-outcome signals', async () => {
    const h = build();
    await h.service.recordOutcomeUse(ctx, input);
    const snapshot = (): string =>
      JSON.stringify({
        rows: h.ledger.rows,
        stamps: h.stamps.stamps,
        marks: h.review.marks,
        proposals: h.pipeline.proposals,
        inserts: h.ledger.insertCalls,
      });
    const before = snapshot();
    for (let index = 0; index < 100; index += 1) {
      const kind = NON_OUTCOME_SIGNAL_KINDS[index % NON_OUTCOME_SIGNAL_KINDS.length];
      if (kind === undefined) {
        throw new Error('signal kind table is empty');
      }
      const result = await h.service.recordNonOutcomeSignal(ctx, { unitId: UNIT, kind });
      expect(result).toEqual({ ok: true, value: { recorded: false } });
    }
    expect(snapshot()).toBe(before);
  });

  it('marks a unit stale when it has no pass within its half-life', async () => {
    const h = build();
    const result = await h.service.sweepStaleness(ctx, NOW);
    expect(result).toEqual({ ok: true, value: { markedStale: 1 } });
    expect(h.review.marks).toEqual([{ unitId: UNIT, state: 'stale' }]);
  });

  it('keeps a unit current when a pass falls inside its half-life', async () => {
    const h = build();
    await h.service.recordOutcomeUse(ctx, input);
    h.clock.advanceMs(10 * 86_400_000);
    const result = await h.service.sweepStaleness(ctx, '2026-03-11T12:00:00.000Z');
    expect(result).toEqual({ ok: true, value: { markedStale: 0 } });
    expect(h.review.marks).toHaveLength(0);
  });

  it('never decays a flavour whose half-life is unbounded', async () => {
    const h = build();
    h.catalog.units = [outcomeUnit({ flavourHalfLifeDays: null })];
    const result = await h.service.sweepStaleness(ctx, NOW);
    expect(result).toEqual({ ok: true, value: { markedStale: 0 } });
  });

  it('scales the half-life by activity on the anchored paths', async () => {
    const h = build();
    await h.service.recordOutcomeUse(ctx, input);
    h.catalog.units = [outcomeUnit({ repo: 'example/app', anchoredPaths: ['src/deploy'] })];
    h.activity.counts = { repoMedianCommits28d: 1, anchoredPathCommits28d: 40 };
    // The factor clips to 0.25, so 30 days shrink to 7.5 days and a 10-day-old pass is too old.
    const result = await h.service.sweepStaleness(ctx, '2026-03-11T12:00:00.000Z');
    expect(result).toEqual({ ok: true, value: { markedStale: 1 } });
    expect(h.activity.requests).toHaveLength(1);
  });

  it('skips units that are already stale or disputed', async () => {
    const h = build();
    h.catalog.units = [
      outcomeUnit({ state: 'stale' }),
      outcomeUnit({ unitId: testUuid(9), state: 'disputed' }),
    ];
    const result = await h.service.sweepStaleness(ctx, NOW);
    expect(result).toEqual({ ok: true, value: { markedStale: 0 } });
  });

  it('rejects a malformed sweep time', async () => {
    const h = build();
    const result = await h.service.sweepStaleness(ctx, 'yesterday');
    expect(result.ok).toBe(false);
  });
});
