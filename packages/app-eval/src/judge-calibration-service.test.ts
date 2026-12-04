// SPDX-License-Identifier: Apache-2.0

import { toIso } from '@ambrosio/kernel';
import { describe, expect, it } from 'vitest';

import {
  JUDGE_RECHECK_SAMPLE_SIZE,
  JudgeCalibrationService,
  canJudgeCloseClaim,
  decideJudgeClosure,
  isFamilyPaused,
  isMeasurementFresh,
  meetsPrecisionBar,
  ownerSelfAgreement,
  recheckState,
  toBlindedItem,
  type ClosableClaim,
  type ClosureContext,
  type ClosureJudge,
} from './judge-calibration-service';
import type { BlindedLabelItem, JudgeMeasurement } from './ports/eval';
import { EVAL_MACHINE_CTX, EVAL_TEST_CTX } from './testing/deps';
import { calibratedMeasurement, createEvalHarness } from './testing/harness';

const NOW = '2026-01-15T12:00:00.000Z';
const current = { promptHash: 'prompt-hash', modelVersion: 'model-version' };

const claim: ClosableClaim = {
  flavour: 'fact',
  flavourFamily: 'general',
  dokLevel: 1,
  highImpact: false,
  isContest: false,
};

function judge(
  overrides: Partial<JudgeMeasurement> = {},
  label: 'entailed' | 'baseless' | 'conflict' = 'entailed',
): ClosureJudge {
  return {
    measurement: calibratedMeasurement('profile', new Date(NOW), overrides),
    verdict: { label, confidence: 0.9 },
    current,
  };
}

const context: ClosureContext = { judgesClose: true, now: NOW, pausedFamilies: [] };

function close(
  overrides: {
    claim?: Partial<ClosableClaim>;
    primary?: ClosureJudge;
    secondary?: ClosureJudge;
    context?: Partial<ClosureContext>;
  } = {},
): ReturnType<typeof decideJudgeClosure> {
  return decideJudgeClosure(
    { ...claim, ...overrides.claim },
    overrides.primary ?? judge({ modelFamily: 'family-a' }),
    overrides.secondary ?? judge({ modelFamily: 'family-b' }),
    { ...context, ...overrides.context },
  );
}

describe('precision bar', () => {
  it('refuses 96 of 100 and accepts 97 of 100', () => {
    expect(meetsPrecisionBar({ correct: 96, total: 100 })).toBe(false);
    expect(meetsPrecisionBar({ correct: 97, total: 100 })).toBe(true);
  });

  it('refuses a measurement smaller than 100 labels however clean', () => {
    expect(meetsPrecisionBar({ correct: 99, total: 99 })).toBe(false);
  });

  it('refuses a measurement claiming more correct labels than were measured', () => {
    expect(meetsPrecisionBar({ correct: 120, total: 100 })).toBe(false);
  });

  it('requires 97 percent of a larger measurement', () => {
    expect(meetsPrecisionBar({ correct: 190, total: 200 })).toBe(false);
    expect(meetsPrecisionBar({ correct: 194, total: 200 })).toBe(true);
  });
});

describe('measurement freshness', () => {
  it('holds for 30 days and fails after', () => {
    const now = new Date(NOW);
    const thirtyDays = toIso(new Date(now.getTime() - 30 * 86_400_000));
    const thirtyOne = toIso(new Date(now.getTime() - 31 * 86_400_000));
    expect(isMeasurementFresh({ measuredAt: thirtyDays }, NOW)).toBe(true);
    expect(isMeasurementFresh({ measuredAt: thirtyOne }, NOW)).toBe(false);
  });

  it('treats an unreadable time as stale', () => {
    expect(isMeasurementFresh({ measuredAt: 'not a time' }, NOW)).toBe(false);
  });
});

describe('closure by two judges', () => {
  it('closes with the shared label when two families calibrated at 97 of 100 agree', () => {
    expect(close()).toEqual({ decision: 'close', label: 'entailed' });
    expect(canJudgeCloseClaim(claim, judge(), judge({ modelFamily: 'family-b' }), context)).toBe(
      true,
    );
  });

  it('sends a claim to review when both judges share a model family', () => {
    expect(close({ secondary: judge({ modelFamily: 'family-a' }) })).toMatchObject({
      decision: 'human_review',
      reason: 'same_model_family',
    });
  });

  it('sends a claim to review when the labels disagree', () => {
    expect(close({ secondary: judge({ modelFamily: 'family-b' }, 'baseless') })).toMatchObject({
      decision: 'human_review',
      reason: 'labels_disagree',
    });
  });

  it('sends a claim to review when either judge sits at 96 of 100', () => {
    expect(close({ primary: judge({ modelFamily: 'family-a', correct: 96 }) })).toMatchObject({
      reason: 'primary_uncalibrated',
    });
    expect(close({ secondary: judge({ modelFamily: 'family-b', correct: 96 }) })).toMatchObject({
      reason: 'secondary_uncalibrated',
    });
  });

  it('keeps normative flavours, deep-knowledge claims, high-impact claims and contests with the owner', () => {
    expect(close({ claim: { flavour: 'policy-rule' } })).toMatchObject({ reason: 'normative' });
    expect(close({ claim: { flavour: 'brainlift/insight' } })).toMatchObject({
      reason: 'normative',
    });
    expect(close({ claim: { dokLevel: 3 } })).toMatchObject({ reason: 'deep_knowledge' });
    expect(close({ claim: { dokLevel: 4 } })).toMatchObject({ reason: 'deep_knowledge' });
    expect(close({ claim: { highImpact: true } })).toMatchObject({ reason: 'high_impact' });
    expect(close({ claim: { isContest: true } })).toMatchObject({ reason: 'contest' });
  });

  it('keeps every claim with the owner when closing judges are switched off', () => {
    expect(close({ context: { judgesClose: false } })).toMatchObject({
      reason: 'judges_close_off',
    });
  });

  it('keeps a paused family with the owner', () => {
    expect(close({ context: { pausedFamilies: ['general'] } })).toMatchObject({
      reason: 'family_paused',
    });
  });

  it('invalidates a measurement when the prompt hash or the model version changed', () => {
    expect(
      close({ primary: judge({ modelFamily: 'family-a', promptHash: 'older' }) }),
    ).toMatchObject({
      reason: 'primary_uncalibrated',
    });
    expect(
      close({ secondary: judge({ modelFamily: 'family-b', modelVersion: 'older' }) }),
    ).toMatchObject({
      reason: 'secondary_uncalibrated',
    });
  });

  it('invalidates a measurement for a different flavour family or one older than 30 days', () => {
    expect(
      close({ primary: judge({ modelFamily: 'family-a', flavourFamily: 'code' }) }),
    ).toMatchObject({
      reason: 'primary_uncalibrated',
    });
    const stale = toIso(new Date(Date.parse(NOW) - 31 * 86_400_000));
    expect(
      close({ secondary: judge({ modelFamily: 'family-b', measuredAt: stale }) }),
    ).toMatchObject({
      reason: 'secondary_uncalibrated',
    });
  });

  it('hands the primary verdict to the owner as a hint', () => {
    const decision = close({ claim: { isContest: true } });
    expect(decision).toMatchObject({ decision: 'human_review', hint: { label: 'entailed' } });
  });
});

describe('owner self-agreement', () => {
  it('measures the share of identical labels', () => {
    expect(ownerSelfAgreement(['entailed', 'baseless'], ['entailed', 'conflict'])).toBe(0.5);
    expect(ownerSelfAgreement([], [])).toBeNull();
  });

  it('pauses a family below 0.90 and not at it or without data', () => {
    expect(isFamilyPaused(0.89)).toBe(true);
    expect(isFamilyPaused(0.9)).toBe(false);
    expect(isFamilyPaused(null)).toBe(false);
  });

  it('flags a check as due after 30 days and pauses on low self-agreement', () => {
    const old = calibratedMeasurement('p', new Date(Date.parse(NOW) - 31 * 86_400_000));
    const fresh = calibratedMeasurement('p', new Date(NOW));
    expect(recheckState(old, NOW, 0.95)).toEqual({ due: true, paused: false });
    expect(recheckState(fresh, NOW, 0.85)).toEqual({ due: false, paused: true });
    expect(recheckState(null, NOW, null)).toEqual({ due: true, paused: false });
  });
});

describe('blinding', () => {
  const leaky = {
    id: 'item-1',
    claim: 'The retention is 30 days.',
    evidence: ['Retention is 30 days.'],
    flavourFamily: 'general',
    verdict: 'entailed',
    model: 'judge-model',
    profile: 'secret-profile',
  } as unknown as BlindedLabelItem;

  it('copies exactly four fields so a leaked verdict, model or profile is dropped', () => {
    expect(Object.keys(toBlindedItem(leaky)).sort()).toEqual([
      'claim',
      'evidence',
      'flavourFamily',
      'id',
    ]);
  });

  it('serves a queue with no verdict key at any depth', async () => {
    const h = createEvalHarness();
    h.calibration.seedQueue([leaky]);
    const service = new JudgeCalibrationService(h.deps, { uow: h.uow, calibration: h.calibration });
    const queue = await service.blindedQueue(EVAL_TEST_CTX, 5);
    expect(queue).toMatchObject({ ok: true });
    expect(JSON.stringify(queue)).not.toMatch(/verdict|model|profile/);
  });

  it('refuses a queue limit that is not a positive integer', async () => {
    const h = createEvalHarness();
    const service = new JudgeCalibrationService(h.deps, { uow: h.uow, calibration: h.calibration });
    for (const limit of [0, -1, 1.5]) {
      expect(await service.blindedQueue(EVAL_TEST_CTX, limit)).toMatchObject({
        ok: false,
        error: { code: 'validation_failed' },
      });
    }
  });
});

describe('owner labels and measurements', () => {
  function serviceFor(h: ReturnType<typeof createEvalHarness>): JudgeCalibrationService {
    return new JudgeCalibrationService(h.deps, { uow: h.uow, calibration: h.calibration });
  }

  it('stores a label for one question and closes the queue entry', async () => {
    const h = createEvalHarness();
    h.calibration.seedQueue([{ id: 'q-1', claim: 'c', evidence: ['e'], flavourFamily: 'general' }]);
    const service = serviceFor(h);
    const stored = await service.recordOwnerLabel(EVAL_TEST_CTX, {
      questionId: 'q-1',
      unitRevisionId: null,
      flavourFamily: 'general',
      supportLabel: 'entailed',
    });
    expect(stored).toMatchObject({
      ok: true,
      value: { supportLabel: 'entailed', questionId: 'q-1' },
    });
    expect(h.calibration.labels).toHaveLength(1);
    expect(await service.blindedQueue(EVAL_TEST_CTX, 5)).toEqual({ ok: true, value: [] });
  });

  it('refuses a machine label, an unknown label, and a label naming both or neither target', async () => {
    const h = createEvalHarness();
    const service = serviceFor(h);
    const base = {
      questionId: 'q-1',
      unitRevisionId: null,
      flavourFamily: 'general',
      supportLabel: 'entailed' as const,
    };
    expect(await service.recordOwnerLabel(EVAL_MACHINE_CTX, base)).toMatchObject({
      ok: false,
      error: { code: 'forbidden' },
    });
    expect(
      await service.recordOwnerLabel(EVAL_TEST_CTX, { ...base, supportLabel: 'maybe' as never }),
    ).toMatchObject({ ok: false, error: { code: 'validation_failed' } });
    expect(
      await service.recordOwnerLabel(EVAL_TEST_CTX, { ...base, unitRevisionId: 'r-1' }),
    ).toMatchObject({ ok: false, error: { code: 'validation_failed' } });
    expect(
      await service.recordOwnerLabel(EVAL_TEST_CTX, { ...base, questionId: null }),
    ).toMatchObject({ ok: false, error: { code: 'validation_failed' } });
    expect(h.calibration.labels).toHaveLength(0);
  });

  it('stamps a measurement with the clock and refuses a machine or an impossible count', async () => {
    const h = createEvalHarness();
    const service = serviceFor(h);
    const { measuredAt: _measuredAt, ...input } = calibratedMeasurement('p', h.clock.now());
    void _measuredAt;
    const stored = await service.recordMeasurement(EVAL_TEST_CTX, input);
    expect(stored).toMatchObject({ ok: true, value: { measuredAt: toIso(h.clock.now()) } });
    expect(await service.recordMeasurement(EVAL_MACHINE_CTX, input)).toMatchObject({
      ok: false,
      error: { code: 'forbidden' },
    });
    expect(
      await service.recordMeasurement(EVAL_TEST_CTX, { ...input, correct: 101, total: 100 }),
    ).toMatchObject({ ok: false, error: { code: 'validation_failed' } });
    expect(h.calibration.measurements).toHaveLength(1);
  });
});

describe('monthly re-check', () => {
  const queue: BlindedLabelItem[] = Array.from({ length: 30 }, (_, index) => ({
    id: `item-${index}`,
    claim: `claim ${index}`,
    evidence: [`evidence ${index}`],
    flavourFamily: 'general',
  }));

  it('queues a blinded sample of 20 once the newest measurement is older than 30 days', async () => {
    const h = createEvalHarness();
    h.calibration.seedQueue(queue);
    h.calibration.seedMeasurement(
      calibratedMeasurement('p', new Date(h.clock.now().getTime() - 31 * 86_400_000)),
    );
    const service = new JudgeCalibrationService(h.deps, { uow: h.uow, calibration: h.calibration });
    const result = await service.recheck(EVAL_TEST_CTX, { profile: 'p', selfAgreement: 0.95 });
    expect(result).toMatchObject({ ok: true, value: { due: true, paused: false } });
    if (result.ok) {
      expect(result.value.sample).toHaveLength(JUDGE_RECHECK_SAMPLE_SIZE);
    }
  });

  it('queues nothing while the measurement is fresh', async () => {
    const h = createEvalHarness();
    h.calibration.seedQueue(queue);
    h.calibration.seedMeasurement(calibratedMeasurement('p', h.clock.now()));
    const service = new JudgeCalibrationService(h.deps, { uow: h.uow, calibration: h.calibration });
    expect(await service.recheck(EVAL_TEST_CTX, { profile: 'p', selfAgreement: null })).toEqual({
      ok: true,
      value: { due: false, paused: false, sample: [] },
    });
  });

  it('pauses the family when owner self-agreement falls below 0.90', async () => {
    const h = createEvalHarness();
    h.calibration.seedQueue(queue);
    h.calibration.seedMeasurement(calibratedMeasurement('p', h.clock.now()));
    const service = new JudgeCalibrationService(h.deps, { uow: h.uow, calibration: h.calibration });
    const result = await service.recheck(EVAL_TEST_CTX, { profile: 'p', selfAgreement: 0.8 });
    expect(result).toMatchObject({ ok: true, value: { paused: true, due: false } });
  });

  it('applies the closing toggle through the service', () => {
    const on = createEvalHarness();
    const off = createEvalHarness({ toggles: { 'judges.close': 'off' } });
    const decide = (h: ReturnType<typeof createEvalHarness>): string => {
      const service = new JudgeCalibrationService(h.deps, {
        uow: h.uow,
        calibration: h.calibration,
      });
      return service.decideClosure(
        claim,
        {
          ...judge({ modelFamily: 'family-a' }),
          measurement: calibratedMeasurement('p', h.clock.now(), { modelFamily: 'family-a' }),
        },
        {
          ...judge({ modelFamily: 'family-b' }),
          measurement: calibratedMeasurement('p', h.clock.now(), { modelFamily: 'family-b' }),
        },
        [],
      ).decision;
    };
    expect(decide(on)).toBe('close');
    expect(decide(off)).toBe('human_review');
  });
});
