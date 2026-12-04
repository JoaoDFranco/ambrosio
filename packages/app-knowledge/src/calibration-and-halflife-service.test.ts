// SPDX-License-Identifier: Apache-2.0
import type { AppDeps, Tx, UseCaseContext } from '@ambrosio/app-kit';
import {
  InMemoryUnitOfWork,
  RecordingEventSink,
  StaticSettings,
  StaticToggles,
  newRecordingLogger,
} from '@ambrosio/app-kit/testing';
import { CALIBRATION_V1 } from '@ambrosio/domain-knowledge';
import { ok, toIso, type Iso8601, type Result } from '@ambrosio/kernel';
import { describe, expect, it } from 'vitest';

import { CalibrationAndHalfLifeService } from './calibration-and-halflife-service';
import type {
  Band,
  CalibrationAdvice,
  CalibrationProposalSink,
  CalibrationReliabilityRecord,
  CalibrationVersionRow,
  CheckLogRow,
  HalfLifeObservationRow,
  PathActivityReader,
  RecheckCandidate,
} from './ports/calibration';
import { MutableClock, sequentialIds, testContext } from './testing';

const NOW = '2026-03-01T12:00:00.000Z';
const MS_PER_DAY = 86_400_000;
const ctx: UseCaseContext = testContext();

class FakeActivity implements PathActivityReader {
  readonly requests: Record<string, unknown>[] = [];
  counts = { repoMedianCommits28d: 10, anchoredPathCommits28d: 10 };

  commits28d(input: {
    repo: string;
    paths: readonly string[];
    sinceIso: Iso8601;
  }): ReturnType<PathActivityReader['commits28d']> {
    this.requests.push({ ...input });
    return Promise.resolve(ok(this.counts));
  }
}

class FakeSink implements CalibrationProposalSink {
  readonly advice: CalibrationAdvice[] = [];
  private readonly keys = new Set<string>();

  stage(
    _tx: Tx,
    _ctx: UseCaseContext,
    advice: CalibrationAdvice,
  ): Promise<Result<{ staged: boolean }>> {
    if (this.keys.has(advice.key)) {
      return Promise.resolve(ok({ staged: false }));
    }
    this.keys.add(advice.key);
    this.advice.push(advice);
    return Promise.resolve(ok({ staged: true }));
  }
}

function build() {
  const deps: AppDeps = {
    clock: new MutableClock(NOW),
    ids: sequentialIds(),
    uow: new InMemoryUnitOfWork(),
    events: new RecordingEventSink(),
    toggles: new StaticToggles(),
    settings: new StaticSettings(),
    logger: newRecordingLogger(),
  };
  const state = {
    checks: [] as CheckLogRow[],
    observations: [] as HalfLifeObservationRow[],
    candidates: [] as RecheckCandidate[],
    version: {
      version: CALIBRATION_V1.version,
      bands: CALIBRATION_V1.bands,
    } as CalibrationVersionRow,
    saved: [] as CalibrationReliabilityRecord[],
  };
  const activity = new FakeActivity();
  const sink = new FakeSink();
  const service = new CalibrationAndHalfLifeService(deps, {
    checks: { checksSince: () => Promise.resolve(ok(state.checks)) },
    activity,
    observations: { observations: () => Promise.resolve(ok(state.observations)) },
    recheck: { candidates: () => Promise.resolve(ok(state.candidates)) },
    versions: { current: () => Promise.resolve(ok(state.version)) },
    proposals: sink,
    reliability: {
      save: (_tx, _ctx, record) => {
        state.saved.push(record);
        return Promise.resolve(ok(undefined));
      },
    },
  });
  return { service, state, activity, sink };
}

function checks(count: number, ones: number, band: Band = 'supported', p = 0.8): CheckLogRow[] {
  return Array.from({ length: count }, (_, index) => ({
    unitId: `unit-${String(index)}`,
    flavour: 'runbook-step',
    band,
    p,
    y: index < ones ? 1 : 0,
  }));
}

function observations(count: number, days: number): HalfLifeObservationRow[] {
  const passed = Date.parse(NOW) - 200 * MS_PER_DAY;
  return Array.from({ length: count }, () => ({
    flavour: 'runbook-step',
    pathGroup: 'src/deploy',
    passedAt: toIso(new Date(passed)),
    firstFailedAt: toIso(new Date(passed + days * MS_PER_DAY)),
    configuredDays: 30,
  }));
}

describe('CalibrationAndHalfLifeService', () => {
  it('computes the Brier score and stores the reliability table', async () => {
    const h = build();
    h.state.checks = [
      { unitId: 'a', flavour: 'f', band: 'supported', p: 0.8, y: 1 },
      { unitId: 'b', flavour: 'f', band: 'supported', p: 0.8, y: 0 },
    ];
    const result = await h.service.recomputeBands(ctx, NOW);
    expect(result.ok && result.value.brier).toBeCloseTo(0.34, 10);
    expect(h.state.saved).toHaveLength(1);
    expect(h.state.saved[0]?.period).toBe('2026-03-01');
    expect(h.state.saved[0]?.buckets).toEqual([
      { lower: 0.8, upper: 0.9, meanP: 0.8, meanY: 0.5, n: 2 },
    ]);
  });

  it('stages no proposal from 199 checks', async () => {
    const h = build();
    h.state.checks = checks(199, 137);
    const result = await h.service.recomputeBands(ctx, NOW);
    expect(result.ok && result.value.proposals).toBe(0);
    expect(h.sink.advice).toHaveLength(0);
  });

  it('stages one calibration version proposal from 200 checks with a gap of 0.11', async () => {
    const h = build();
    h.state.checks = checks(200, 138);
    const result = await h.service.recomputeBands(ctx, NOW);
    expect(result.ok && result.value.proposals).toBe(1);
    expect(h.sink.advice).toEqual([
      {
        kind: 'calibration_version',
        key: 'calibration:2026-03-01:runbook-step:supported',
        flavour: 'runbook-step',
        band: 'supported',
        newP: 0.69,
        nextVersion: CALIBRATION_V1.version + 1,
        observationCount: 200,
      },
    ]);
  });

  it('stages nothing when the gap is exactly 0.10', async () => {
    const h = build();
    h.state.checks = checks(200, 140);
    const result = await h.service.recomputeBands(ctx, NOW);
    expect(result.ok && result.value.proposals).toBe(0);
  });

  it('does not stage the same calibration advice twice for one day', async () => {
    const h = build();
    h.state.checks = checks(200, 138);
    await h.service.recomputeBands(ctx, NOW);
    const again = await h.service.recomputeBands(ctx, NOW);
    expect(again.ok && again.value.proposals).toBe(0);
    expect(h.sink.advice).toHaveLength(1);
  });

  it('treats an empty window as no data without writing', async () => {
    const h = build();
    const result = await h.service.recomputeBands(ctx, NOW);
    expect(result).toEqual({ ok: true, value: { brier: 0, proposals: 0 } });
    expect(h.state.saved).toHaveLength(0);
  });

  it('ranks the recheck queue by expected error times impact with a stable tie order', async () => {
    const h = build();
    h.state.candidates = [
      { unitId: 'b', p: 0.5, impactWeight: 1 },
      { unitId: 'a', p: 0.5, impactWeight: 1 },
      { unitId: 'c', p: 0.5, impactWeight: 4 },
      { unitId: 'd', p: 0.99, impactWeight: 1 },
    ];
    const result = await h.service.rankRecheckQueue(ctx, 3);
    expect(result).toEqual({
      ok: true,
      value: [
        { unitId: 'c', priority: 1 },
        { unitId: 'a', priority: 0.25 },
        { unitId: 'b', priority: 0.25 },
      ],
    });
  });

  it('rejects a recheck queue limit outside the allowed range', async () => {
    const h = build();
    expect((await h.service.rankRecheckQueue(ctx, 0)).ok).toBe(false);
    expect((await h.service.rankRecheckQueue(ctx, 1.5)).ok).toBe(false);
    expect((await h.service.rankRecheckQueue(ctx, 501)).ok).toBe(false);
  });

  it('clips a busy anchored area to a factor of 0.25', async () => {
    const h = build();
    h.activity.counts = { repoMedianCommits28d: 1, anchoredPathCommits28d: 40 };
    const result = await h.service.effectiveHalfLife(
      ctx,
      { flavourHalfLifeDays: 40, repo: 'example/app', anchoredPaths: ['src/deploy'] },
      NOW,
    );
    expect(result).toEqual({
      ok: true,
      value: { days: 10, activityFactor: 0.25, anchoredCommitCount28d: 40 },
    });
  });

  it('clips a quiet anchored area to a factor of 2.0 and never returns NaN', async () => {
    const h = build();
    h.activity.counts = { repoMedianCommits28d: 10, anchoredPathCommits28d: 0 };
    const quiet = await h.service.effectiveHalfLife(
      ctx,
      { flavourHalfLifeDays: 40, repo: 'example/app', anchoredPaths: ['src/deploy'] },
      NOW,
    );
    expect(quiet).toEqual({
      ok: true,
      value: { days: 80, activityFactor: 2, anchoredCommitCount28d: 0 },
    });
    h.activity.counts = { repoMedianCommits28d: Number.NaN, anchoredPathCommits28d: Number.NaN };
    const broken = await h.service.effectiveHalfLife(
      ctx,
      { flavourHalfLifeDays: 40, repo: 'example/app', anchoredPaths: ['src/deploy'] },
      NOW,
    );
    expect(broken.ok).toBe(true);
    if (broken.ok) {
      expect(Number.isNaN(broken.value.activityFactor)).toBe(false);
      expect(Number.isNaN(broken.value.days)).toBe(false);
      expect(broken.value).toEqual({
        days: 10,
        activityFactor: 0.25,
        anchoredCommitCount28d: 0,
      });
    }
  });

  it('uses a factor of 1.0 and never asks for activity when no path is anchored', async () => {
    const h = build();
    const result = await h.service.effectiveHalfLife(
      ctx,
      { flavourHalfLifeDays: 40, anchoredPaths: [] },
      NOW,
    );
    expect(result).toEqual({
      ok: true,
      value: { days: 40, activityFactor: 1, anchoredCommitCount28d: 0 },
    });
    expect(h.activity.requests).toHaveLength(0);
  });

  it('keeps an unbounded half-life unbounded', async () => {
    const h = build();
    const result = await h.service.effectiveHalfLife(
      ctx,
      { flavourHalfLifeDays: null, anchoredPaths: [] },
      NOW,
    );
    expect(result.ok && result.value.days).toBeNull();
  });

  it('asks the activity port for paths and times only, never for an author', async () => {
    const h = build();
    await h.service.effectiveHalfLife(
      ctx,
      { flavourHalfLifeDays: 40, repo: 'example/app', anchoredPaths: ['src/deploy'] },
      NOW,
    );
    expect(h.activity.requests).toHaveLength(1);
    expect(Object.keys(h.activity.requests[0] ?? {}).sort()).toEqual(['paths', 'repo', 'sinceIso']);
  });

  it('stages an empirical half-life proposal from 20 observations that drift by 51 percent', async () => {
    const h = build();
    h.state.observations = observations(20, 45.3);
    const result = await h.service.proposeEmpiricalHalfLives(ctx, NOW);
    expect(result).toEqual({ ok: true, value: { proposals: 1 } });
    expect(h.sink.advice[0]).toMatchObject({
      kind: 'empirical_half_life',
      key: 'half-life:2026-03:runbook-step:src/deploy',
      proposedDays: 45,
      observationCount: 20,
    });
  });

  it('stages nothing for 19 observations or for drift of 50 percent or less', async () => {
    const h = build();
    h.state.observations = observations(19, 60);
    expect((await h.service.proposeEmpiricalHalfLives(ctx, NOW)).ok).toBe(true);
    h.state.observations = observations(20, 45);
    await h.service.proposeEmpiricalHalfLives(ctx, NOW);
    expect(h.sink.advice).toHaveLength(0);
  });

  it('skips observations with malformed timestamps without failing the job', async () => {
    const h = build();
    h.state.observations = [
      ...observations(20, 45.3).slice(1),
      { ...(observations(1, 45.3)[0] as HalfLifeObservationRow), passedAt: 'not a time' },
    ];
    const result = await h.service.proposeEmpiricalHalfLives(ctx, NOW);
    expect(result).toEqual({ ok: true, value: { proposals: 0 } });
  });

  it('rejects a malformed job time', async () => {
    const h = build();
    expect((await h.service.recomputeBands(ctx, 'soon')).ok).toBe(false);
    expect((await h.service.proposeEmpiricalHalfLives(ctx, 'soon')).ok).toBe(false);
  });
});
