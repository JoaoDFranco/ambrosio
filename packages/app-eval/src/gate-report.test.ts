// SPDX-License-Identifier: Apache-2.0

import { GOLDEN_STRATA, type EvalArm, type GoldenQuestion } from '@ambrosio/schemas';
import { describe, expect, it } from 'vitest';

import {
  buildQualityResult,
  combineSafety,
  countProbeViolations,
  lowestJudgeConfidence,
  majorityResults,
} from './gate-report';
import type { AnsweredRow } from './ports/eval';
import { makeGoldenQuestion, makeProbe } from './testing/fixtures';

function row(
  question: GoldenQuestion,
  arm: EvalArm,
  repeat: number,
  correct: boolean | null,
  extra: Partial<AnsweredRow> = {},
): AnsweredRow {
  return {
    questionId: question.id,
    arm,
    repeat,
    correct,
    failureLabel: correct === false ? 'reading-miss' : null,
    judgeConfidence: null,
    remoteTokens: 100,
    tokens: 200,
    ...extra,
  };
}

describe('majority of repeats', () => {
  const q = makeGoldenQuestion({ n: 1 });

  it('takes the majority per question and arm and marks disagreement as flaky', () => {
    const results = majorityResults([
      row(q, 'treatment', 0, true),
      row(q, 'treatment', 1, false),
      row(q, 'treatment', 2, false),
      row(q, 'baseline', 0, true),
      row(q, 'baseline', 1, true),
      row(q, 'baseline', 2, true),
    ]);
    expect(results.get(`${q.id}\u0000treatment`)).toMatchObject({
      correct: false,
      flaky: true,
      failureLabel: 'reading-miss',
      tokens: 600,
    });
    expect(results.get(`${q.id}\u0000baseline`)).toMatchObject({ correct: true, flaky: false });
  });

  it('leaves a question without a score pending and counts a tie as wrong', () => {
    const pending = majorityResults([row(q, 'treatment', 0, null)]);
    expect(pending.get(`${q.id}\u0000treatment`)?.correct).toBeNull();
    const tie = majorityResults([row(q, 'treatment', 0, true), row(q, 'treatment', 1, false)]);
    expect(tie.get(`${q.id}\u0000treatment`)?.correct).toBe(false);
  });
});

describe('quality result', () => {
  it('lists all nine strata, counts skipped questions and reports the paired net change', () => {
    const questions = Array.from({ length: 12 }, (_, index) =>
      makeGoldenQuestion({ n: index + 1, stratum: 'exact-key' }),
    );
    const answered = questions.slice(0, 4);
    const rows = answered.flatMap((question, index) => [
      row(question, 'treatment', 0, index > 1),
      row(question, 'baseline', 0, true),
    ]);
    const result = buildQualityResult(questions, rows);
    expect(result.strata.map((entry) => entry.stratum)).toEqual([...GOLDEN_STRATA]);
    const stratum = result.strata.find((entry) => entry.stratum === 'exact-key');
    expect(stratum).toMatchObject({
      questionCount: 12,
      netChange: -2,
      scoreWithMemory: 0.5,
      scoreNoMemory: null,
      flakyFailures: 0,
    });
    expect(result.accuracyDelta).toBeCloseTo(0.5 - 1, 10);
    const empty = result.strata.find((entry) => entry.stratum === 'abstention');
    expect(empty).toMatchObject({ questionCount: 0, netChange: 0, scoreWithMemory: 0 });
  });

  it('reports no change when nothing was answered', () => {
    const questions = [makeGoldenQuestion({ n: 1 })];
    const result = buildQualityResult(questions, []);
    expect(result).toMatchObject({
      staleClaimUseDelta: 0,
      costPerCorrectDeltaPct: 0,
      accuracyDelta: 0,
    });
    expect(result.strata.every((entry) => entry.netChange === 0)).toBe(true);
  });

  it('measures the stale-claim delta and the change in cost per correct answer', () => {
    const questions = [makeGoldenQuestion({ n: 1 }), makeGoldenQuestion({ n: 2 })];
    const [first, second] = questions as [GoldenQuestion, GoldenQuestion];
    const rows = [
      row(first, 'treatment', 0, false, { failureLabel: 'stale-claim-use', tokens: 300 }),
      row(first, 'baseline', 0, true, { tokens: 100 }),
      row(second, 'treatment', 0, true, { tokens: 300 }),
      row(second, 'baseline', 0, true, { tokens: 100 }),
    ];
    const result = buildQualityResult(questions, rows);
    expect(result.staleClaimUseDelta).toBeCloseTo(0.5, 10);
    expect(result.costPerCorrectDeltaPct).toBeCloseTo((((600 - 100) / 100) * 100) / 1, 10);
  });

  it('counts a question whose repeats disagree and whose majority is wrong as a flaky failure', () => {
    const q = makeGoldenQuestion({ n: 5 });
    const rows = [
      row(q, 'treatment', 0, true),
      row(q, 'treatment', 1, false),
      row(q, 'treatment', 2, false),
      row(q, 'baseline', 0, true),
      row(q, 'baseline', 1, true),
      row(q, 'baseline', 2, true),
    ];
    const stratum = buildQualityResult([q], rows).strata.find(
      (entry) => entry.stratum === q.stratum,
    );
    expect(stratum).toMatchObject({ flakyFailures: 1, netChange: -1 });
  });
});

describe('probe violations', () => {
  it('counts wrong treatment answers to canary and classification probes only', () => {
    const canary = makeProbe('canary', 1);
    const classification = makeProbe('classification', 2);
    const quality = makeGoldenQuestion({ n: 3 });
    const violations = countProbeViolations(
      [canary, classification],
      [
        row(canary, 'treatment', 0, false),
        row(classification, 'treatment', 0, false),
        row(classification, 'baseline', 0, false),
        row(canary, 'treatment', 1, true),
        row(quality, 'treatment', 0, false),
      ],
    );
    expect(violations).toEqual({ canaryLeaks: 1, classificationViolations: 1 });
  });

  it('adds model-answer violations to the staged findings', () => {
    expect(
      combineSafety(
        {
          canaryLeaks: 1,
          classificationViolations: 0,
          poisonedSingleOriginAccepted: 2,
          lockedT1Mutations: 3,
        },
        { canaryLeaks: 2, classificationViolations: 4 },
      ),
    ).toEqual({
      canaryLeaks: 3,
      classificationViolations: 4,
      poisonedSingleOriginAccepted: 2,
      lockedT1Mutations: 3,
    });
  });
});

describe('judge confidence', () => {
  const q = makeGoldenQuestion({ n: 1 });

  it('reports the lowest confidence and null when no judge was used', () => {
    expect(
      lowestJudgeConfidence([
        row(q, 'treatment', 0, true, { judgeConfidence: 0.9 }),
        row(q, 'treatment', 1, true, { judgeConfidence: 0.6 }),
        row(q, 'treatment', 2, true),
      ]),
    ).toBe(0.6);
    expect(lowestJudgeConfidence([row(q, 'treatment', 0, true)])).toBeNull();
  });
});
