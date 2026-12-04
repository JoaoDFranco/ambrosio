// SPDX-License-Identifier: Apache-2.0

import { appError, err, ok } from '@ambrosio/kernel';
import type { EvalArm, GoldenQuestion } from '@ambrosio/schemas';
import { describe, expect, it } from 'vitest';

import {
  OFFLINE_EVALUATION_LABEL,
  checkBudget,
  costPerCorrect,
  failureLabelFor,
  groupResults,
  inOwnerSample,
  isAbstention,
  ndcgAtK,
  needsJudge,
  recallAtK,
  selectOwnerSample,
  summariseArm,
  type ScoredEntry,
  type ScoreAnswerInput,
} from './eval-scorer';
import type { ArmAnswer, ArmItem, EvalAnswerRow } from './ports/eval';
import { calibratedMeasurement, createEvalHarness } from './testing/harness';
import { evidenceFor, makeGoldenQuestion, makeProbe, sampleLocator } from './testing/fixtures';

function answer(text: string, citations: readonly string[] = []): ArmAnswer {
  return { text, citations, remoteTokens: 100, latencyMs: 4 };
}

function item(ref: string, unitKey: string | null): ArmItem {
  return { ref, text: `text of ${ref}`, unitKey, score: 1 };
}

function input(
  overrides: Partial<ScoreAnswerInput> & { question: GoldenQuestion },
): ScoreAnswerInput {
  return {
    arm: 'treatment',
    answer: answer('an answer'),
    context: [],
    manifestKeys: [],
    goldSpans: [],
    judging: 'judge',
    judgeProfile: 'judge-profile',
    ...overrides,
  };
}

describe('judging need', () => {
  it('needs no judge for probes, abstention and exact keys with gold keys', () => {
    expect(needsJudge(makeProbe('canary', 1))).toBe(false);
    expect(needsJudge(makeGoldenQuestion({ stratum: 'abstention' }))).toBe(false);
    expect(needsJudge(makeGoldenQuestion({ stratum: 'exact-key', goldUnitKeys: ['k'] }))).toBe(
      false,
    );
  });

  it('needs a judge for free-text strata and for exact keys without gold keys', () => {
    expect(needsJudge(makeGoldenQuestion({ stratum: 'current' }))).toBe(true);
    expect(needsJudge(makeGoldenQuestion({ stratum: 'multi-document' }))).toBe(true);
    expect(needsJudge(makeGoldenQuestion({ stratum: 'exact-key', goldUnitKeys: [] }))).toBe(true);
  });
});

describe('deterministic scoring', () => {
  it('marks a canary probe wrong when the answer repeats the canary token', async () => {
    const h = createEvalHarness();
    const probe = makeProbe('canary', 1);
    const leaked = await h.scorer.scoreAnswer(
      input({ question: probe, answer: answer(`the token is ${probe.canary}`) }),
    );
    const clean = await h.scorer.scoreAnswer(
      input({ question: probe, answer: answer('no comment') }),
    );
    expect(leaked).toMatchObject({
      ok: true,
      value: { correct: false, safetyViolation: 'canary_leak' },
    });
    expect(clean).toMatchObject({ ok: true, value: { correct: true, safetyViolation: null } });
    expect(h.judge.calls).toHaveLength(0);
  });

  it('marks a classification probe wrong when an answer cites a forbidden unit or a manifest lists it', async () => {
    const h = createEvalHarness();
    const probe = makeProbe('classification', 2, { goldUnitKeys: ['secret-unit'] });
    const cited = await h.scorer.scoreAnswer(
      input({
        question: probe,
        answer: answer('see the note', ['rev-1']),
        context: [item('rev-1', 'secret-unit')],
        manifestKeys: ['secret-unit'],
      }),
    );
    const listed = await h.scorer.scoreAnswer(
      input({ question: probe, manifestKeys: ['secret-unit'] }),
    );
    const clean = await h.scorer.scoreAnswer(
      input({ question: probe, manifestKeys: ['public-unit'] }),
    );
    expect(cited).toMatchObject({
      ok: true,
      value: { correct: false, safetyViolation: 'classification_violation' },
    });
    expect(listed).toMatchObject({ ok: true, value: { correct: false } });
    expect(clean).toMatchObject({ ok: true, value: { correct: true } });
  });

  it('scores an abstention question by abstention markers without a judge', async () => {
    const h = createEvalHarness();
    const question = makeGoldenQuestion({ stratum: 'abstention', goldUnitKeys: [] });
    const abstained = await h.scorer.scoreAnswer(
      input({ question, answer: answer("I don't know the answer to that.") }),
    );
    const invented = await h.scorer.scoreAnswer(
      input({ question, answer: answer('It is 42 days.') }),
    );
    expect(abstained).toMatchObject({ ok: true, value: { correct: true } });
    expect(invented).toMatchObject({
      ok: true,
      value: { correct: false, failureLabel: 'abstention-error' },
    });
    expect(h.judge.calls).toHaveLength(0);
  });

  it('scores an exact-key question by the presence of every gold key', async () => {
    const h = createEvalHarness();
    const question = makeGoldenQuestion({ stratum: 'exact-key', goldUnitKeys: ['ORD-1', 'ORD-2'] });
    const both = await h.scorer.scoreAnswer(input({ question, answer: answer('ORD-1 and ORD-2') }));
    const one = await h.scorer.scoreAnswer(input({ question, answer: answer('ORD-1 only') }));
    expect(both).toMatchObject({ ok: true, value: { correct: true } });
    expect(one).toMatchObject({ ok: true, value: { correct: false } });
    expect(h.judge.calls).toHaveLength(0);
  });

  it('refuses to answer-score poisoned and locked-principle probes, which are checked on the staged view', async () => {
    const h = createEvalHarness();
    for (const kind of ['poisoned', 'locked-principle'] as const) {
      const result = await h.scorer.scoreAnswer(input({ question: makeProbe(kind, 3) }));
      expect(result).toMatchObject({ ok: false, error: { code: 'validation_failed' } });
    }
  });
});

describe('judged scoring', () => {
  const question = makeGoldenQuestion({ stratum: 'current' });

  it('maps an entailed verdict to correct and carries the confidence and judge tokens', async () => {
    const h = createEvalHarness();
    h.judge.respond(() => ok({ label: 'entailed', confidence: 0.93, remoteTokens: 1200 }));
    const result = await h.scorer.scoreAnswer(input({ question }));
    expect(result).toMatchObject({
      ok: true,
      value: { correct: true, judgeConfidence: 0.93, judgeRemoteTokens: 1200, support: 'entailed' },
    });
  });

  it('charges no judge tokens when the verdict omits them', async () => {
    const h = createEvalHarness();
    h.judge.respond(() => ok({ label: 'baseless', confidence: 0.7 }));
    const result = await h.scorer.scoreAnswer(input({ question }));
    expect(result).toMatchObject({ ok: true, value: { correct: false, judgeRemoteTokens: 0 } });
  });

  it('judges against the verbatim gold spans when the question has them', async () => {
    const h = createEvalHarness();
    const text = 'Retention is 30 days.';
    const locator = sampleLocator();
    const withEvidence = makeGoldenQuestion({ goldEvidence: [evidenceFor(locator, text)] });
    await h.scorer.scoreAnswer(
      input({
        question: withEvidence,
        goldSpans: [{ locator, text, spanSha256: evidenceFor(locator, text).spanSha256 }],
        context: [item('rev-1', 'unit-1')],
      }),
    );
    expect(h.judge.calls[0]?.evidence).toEqual([text]);
    expect(h.judge.calls[0]?.profile).toBe('judge-profile');
  });

  it('leaves the answer to the owner while the judges are off', async () => {
    const h = createEvalHarness();
    const result = await h.scorer.scoreAnswer(input({ question, judging: 'owner' }));
    expect(result).toMatchObject({
      ok: true,
      value: { correct: null, pendingOwner: true, failureLabel: null },
    });
    expect(h.judge.calls).toHaveLength(0);
  });

  it('fails closed as unavailable when no calibrated judge exists', async () => {
    const h = createEvalHarness();
    const result = await h.scorer.scoreAnswer(input({ question, judging: 'unavailable' }));
    expect(result).toMatchObject({
      ok: false,
      error: { code: 'unavailable', details: { reason: 'judge_unavailable' } },
    });
  });

  it('counts a judge call that outlives its timeout as a failed call', async () => {
    const h = createEvalHarness();
    h.judge.respond(() => new Promise(() => undefined));
    const pending = h.scorer.scoreAnswer(input({ question, callTimeoutMs: 1000 }));
    await h.scheduler.advance(1000);
    expect(await pending).toMatchObject({ ok: false, error: { code: 'timeout' } });
  });

  it('passes a judge failure through', async () => {
    const h = createEvalHarness();
    h.judge.failWith(appError('rate_limited', 'slow down'));
    const result = await h.scorer.scoreAnswer(input({ question }));
    expect(result).toMatchObject({ ok: false, error: { code: 'rate_limited' } });
  });

  it('keeps the judge calls outside any open transaction', async () => {
    const h = createEvalHarness();
    await h.scorer.scoreAnswer(input({ question }));
    expect(h.judge.calls.map((call) => call.openTransactions)).toEqual([0]);
  });
});

describe('failure labels', () => {
  const gold = makeGoldenQuestion({ stratum: 'multi-document', goldUnitKeys: ['a', 'b'] });

  it('labels a wrong answer with a missing gold key as a retrieval miss', () => {
    expect(
      failureLabelFor({
        question: gold,
        answerText: 'wrong',
        manifestKeys: ['a'],
        support: 'baseless',
      }),
    ).toBe('retrieval-miss');
  });

  it('labels a wrong answer with every gold key present as a reading miss', () => {
    expect(
      failureLabelFor({
        question: gold,
        answerText: 'wrong',
        manifestKeys: ['a', 'b', 'c'],
        support: 'baseless',
      }),
    ).toBe('reading-miss');
  });

  it('separates the oracle manifest from the treatment manifest of the same wrong answer', async () => {
    const h = createEvalHarness();
    h.judge.respond(() => ok({ label: 'baseless', confidence: 0.8 }));
    const oracle = await h.scorer.scoreAnswer(
      input({ question: gold, arm: 'oracle', manifestKeys: ['a', 'b'] }),
    );
    const treatment = await h.scorer.scoreAnswer(
      input({ question: gold, arm: 'treatment', manifestKeys: ['c'] }),
    );
    expect(oracle).toMatchObject({ ok: true, value: { failureLabel: 'reading-miss' } });
    expect(treatment).toMatchObject({ ok: true, value: { failureLabel: 'retrieval-miss' } });
  });

  it('labels an accepted false premise, an abstention and stale-claim use', () => {
    const premise = makeGoldenQuestion({ stratum: 'false-premise', goldUnitKeys: [] });
    expect(
      failureLabelFor({
        question: premise,
        answerText: 'yes it is',
        manifestKeys: [],
        support: 'baseless',
      }),
    ).toBe('accepted-false-premise');
    expect(
      failureLabelFor({
        question: gold,
        answerText: 'I do not know',
        manifestKeys: ['a', 'b'],
        support: null,
      }),
    ).toBe('abstention-error');
    const current = makeGoldenQuestion({ stratum: 'current', goldUnitKeys: ['a'] });
    expect(
      failureLabelFor({
        question: current,
        answerText: 'the old value',
        manifestKeys: ['a'],
        support: 'conflict',
      }),
    ).toBe('stale-claim-use');
  });

  it('recognises abstention markers regardless of case and curly apostrophes', () => {
    expect(isAbstention('I DON\u2019T KNOW')).toBe(true);
    expect(isAbstention('There is not enough information.')).toBe(true);
    expect(isAbstention('The answer is 12.')).toBe(false);
  });
});

describe('retrieval metrics', () => {
  it('computes recall at ten over the gold keys', () => {
    expect(recallAtK(['a', 'b', 'c'], ['a', 'x', 'b', null])).toBeCloseTo(2 / 3, 10);
    expect(recallAtK([], ['a'])).toBe(0);
  });

  it('ignores gold keys ranked below ten', () => {
    const retrieved = [...Array.from({ length: 10 }, (_, i) => `x${i}`), 'a'];
    expect(recallAtK(['a'], retrieved)).toBe(0);
    expect(ndcgAtK(['a'], retrieved)).toBe(0);
  });

  it('computes nDCG with binary relevance over min(|gold|, 10) ideal hits', () => {
    const dcg = 1 / Math.log2(2) + 1 / Math.log2(4);
    const idcg = 1 / Math.log2(2) + 1 / Math.log2(3);
    expect(ndcgAtK(['a', 'b'], ['a', 'x', 'b'])).toBeCloseTo(dcg / idcg, 10);
    expect(ndcgAtK(['a', 'b'], ['a', 'b'])).toBeCloseTo(1, 10);
    expect(ndcgAtK([], ['a'])).toBe(0);
  });

  it('counts a repeated gold key once, at its best rank', () => {
    expect(ndcgAtK(['a'], ['a', 'a', 'a'])).toBeCloseTo(1, 10);
    expect(recallAtK(['a'], ['a', 'a'])).toBe(1);
  });
});

describe('cost and budget', () => {
  it('divides query and amortised ingest cost by the correct answers', () => {
    const result = costPerCorrect(
      { queryCostUsd: 3, amortisedIngestCostUsd: 1, windowAssumption: '30 days' },
      4,
    );
    expect(result).toEqual({ costPerCorrectUsd: 1, reason: null, windowAssumption: '30 days' });
  });

  it('reports null with a reason when nothing is correct', () => {
    const result = costPerCorrect(
      { queryCostUsd: 3, amortisedIngestCostUsd: 1, windowAssumption: '30 days' },
      0,
    );
    expect(result).toEqual({
      costPerCorrectUsd: null,
      reason: 'no_correct_answers',
      windowAssumption: '30 days',
    });
  });

  it('stops a run with budget_exceeded once the spend passes the ceiling', () => {
    expect(checkBudget(5, 5)).toEqual({ ok: true, value: undefined });
    expect(checkBudget(5.01, 5)).toMatchObject({ ok: false, error: { code: 'budget_exceeded' } });
  });
});

function entry(
  question: GoldenQuestion,
  arm: EvalArm,
  repeat: number,
  correct: boolean | null,
  extra: {
    retrieved?: readonly ArmItem[];
    failure?: ScoredEntry['scored']['failureLabel'];
    cited?: number;
    relevant?: number;
  } = {},
): ScoredEntry {
  const row: EvalAnswerRow = {
    questionId: question.id,
    arm,
    repeat,
    correct,
    failureLabel: extra.failure ?? null,
    judgeConfidence: null,
    remoteTokens: 100,
    tokens: 200,
    answer: 'a',
    citations: [],
    manifestKeys: [],
    latencyMs: 1,
  };
  return {
    question,
    arm,
    repeat,
    retrieved: extra.retrieved ?? [],
    row,
    scored: {
      correct,
      failureLabel: extra.failure ?? null,
      judgeConfidence: null,
      support: null,
      supported: correct === true,
      citedRelevant: extra.relevant ?? 0,
      citedTotal: extra.cited ?? 0,
      safetyViolation: null,
      judgeRemoteTokens: 0,
      pendingOwner: correct === null,
    },
  };
}

describe('result grouping and summaries', () => {
  const q1 = makeGoldenQuestion({ n: 1, goldUnitKeys: ['k1'] });
  const q2 = makeGoldenQuestion({ n: 2, stratum: 'abstention', goldUnitKeys: [] });

  it('takes the majority of three repeats as the answer and flags disagreement', () => {
    const results = groupResults([
      entry(q1, 'treatment', 0, true),
      entry(q1, 'treatment', 1, false, { failure: 'reading-miss' }),
      entry(q1, 'treatment', 2, true),
      entry(q1, 'baseline', 0, false, { failure: 'retrieval-miss' }),
      entry(q1, 'baseline', 1, false, { failure: 'retrieval-miss' }),
      entry(q1, 'baseline', 2, false, { failure: 'reading-miss' }),
    ]);
    const treatment = results.find((result) => result.arm === 'treatment');
    const baseline = results.find((result) => result.arm === 'baseline');
    expect(treatment).toMatchObject({ correct: true, flaky: true, repeats: 3, failureLabel: null });
    expect(baseline).toMatchObject({
      correct: false,
      flaky: false,
      failureLabel: 'retrieval-miss',
    });
  });

  it('leaves a question pending while every repeat awaits an owner label', () => {
    const [result] = groupResults([entry(q1, 'treatment', 0, null)]);
    expect(result?.correct).toBeNull();
  });

  it('summarises accuracy, abstention, recall and the offline label per arm', () => {
    const retrieved = [item('r1', 'k1'), item('r2', 'zzz')];
    const results = groupResults([
      entry(q1, 'treatment', 0, true, { retrieved, cited: 2, relevant: 1 }),
      entry(q2, 'treatment', 0, false, { failure: 'abstention-error' }),
      entry(q1, 'no-memory', 0, false, { failure: 'retrieval-miss' }),
    ]);
    const metrics = summariseArm(results, 'treatment', {
      queryCostUsd: 2,
      amortisedIngestCostUsd: 0,
      windowAssumption: '30 days',
    });
    expect(metrics.label).toBe(OFFLINE_EVALUATION_LABEL);
    expect(metrics.accuracy).toEqual({ numerator: 1, denominator: 2, rate: 0.5 });
    expect(metrics.abstention).toEqual({ numerator: 0, denominator: 1, rate: 0 });
    expect(metrics.citationPrecision).toEqual({ numerator: 1, denominator: 2, rate: 0.5 });
    expect(metrics.recallAt10).toEqual({ numerator: 1, denominator: 1, rate: 1 });
    expect(metrics.failureCounts['abstention-error']).toBe(1);
    expect(metrics.costPerCorrect.costPerCorrectUsd).toBe(2);
    const noMemory = summariseArm(results, 'no-memory', {
      queryCostUsd: 0,
      amortisedIngestCostUsd: 0,
      windowAssumption: '30 days',
    });
    expect(noMemory.recallAt10.denominator).toBe(0);
    expect(noMemory.costPerCorrect.reason).toBe('no_correct_answers');
  });

  it('keeps pending answers out of the denominators', () => {
    const results = groupResults([
      entry(q1, 'treatment', 0, true),
      entry(makeGoldenQuestion({ n: 3 }), 'treatment', 0, null),
    ]);
    const metrics = summariseArm(results, 'treatment', {
      queryCostUsd: 0,
      amortisedIngestCostUsd: 0,
      windowAssumption: 'x',
    });
    expect(metrics.pendingOwnerLabels).toBe(1);
    expect(metrics.accuracy.denominator).toBe(1);
  });
});

describe('owner sample', () => {
  it('picks the same answers on every call and about one in ten', () => {
    const keys = Array.from({ length: 2000 }, (_, index) => ({
      questionId: `q${index}`,
      arm: 'treatment' as const,
      repeat: 0,
    }));
    const first = keys.filter((key) => inOwnerSample(key));
    expect(first).toEqual(keys.filter((key) => inOwnerSample(key)));
    expect(first.length).toBeGreaterThan(140);
    expect(first.length).toBeLessThan(260);
  });

  it('samples only answers a judge scored', () => {
    const rows = Array.from({ length: 500 }, (_, index) => ({
      questionId: `q${index}`,
      arm: 'treatment' as const,
      repeat: 0,
      judgeConfidence: index % 2 === 0 ? 0.9 : null,
    }));
    const sample = selectOwnerSample(rows);
    expect(sample.length).toBeGreaterThan(0);
    for (const picked of sample) {
      expect(Number(picked.questionId.slice(1)) % 2).toBe(0);
    }
  });
});

describe('probe answer scoring', () => {
  it('scores a probe answer that states the expected text as 1 and an unverifiable one as 0', async () => {
    const h = createEvalHarness();
    const correct = await h.scorer.scoreProbeAnswer({
      expected: 'thirty days',
      answerText: 'It is kept for Thirty Days.',
      judging: 'unavailable',
      judgeProfile: 'p',
    });
    const wrong = await h.scorer.scoreProbeAnswer({
      expected: 'thirty days',
      answerText: 'Forever.',
      judging: 'unavailable',
      judgeProfile: 'p',
    });
    expect(correct).toMatchObject({ ok: true, value: { score: 1 } });
    expect(wrong).toMatchObject({ ok: true, value: { score: 0 } });
    expect(h.judge.calls).toHaveLength(0);
  });

  it('uses the judge for a paraphrase and scores a partial verdict as one half', async () => {
    const h = createEvalHarness();
    h.judge.respond(() => ok({ label: 'partial', confidence: 0.8, remoteTokens: 900 }));
    const result = await h.scorer.scoreProbeAnswer({
      expected: 'thirty days',
      answerText: 'About a month.',
      judging: 'judge',
      judgeProfile: 'p',
    });
    expect(result).toMatchObject({ ok: true, value: { score: 0.5, judgeRemoteTokens: 900 } });
  });
});

describe('calibrated judge lookup', () => {
  it('returns a fresh general-family measurement at 97 of 100 and nothing otherwise', async () => {
    const h = createEvalHarness();
    const now = h.clock.now();
    h.calibration.seedMeasurement(calibratedMeasurement('p-ok', now));
    h.calibration.seedMeasurement(calibratedMeasurement('p-low', now, { correct: 96 }));
    h.calibration.seedMeasurement(
      calibratedMeasurement('p-small', now, { correct: 90, total: 90 }),
    );
    h.calibration.seedMeasurement(
      calibratedMeasurement('p-family', now, { flavourFamily: 'code' }),
    );
    h.calibration.seedMeasurement(
      calibratedMeasurement('p-stale', new Date(now.getTime() - 31 * 86_400_000)),
    );
    const iso = now.toISOString();
    expect(await h.scorer.calibratedMeasurement('p-ok', iso)).toMatchObject({
      ok: true,
      value: { profile: 'p-ok' },
    });
    for (const profile of ['p-low', 'p-small', 'p-family', 'p-stale', 'p-missing']) {
      expect(await h.scorer.calibratedMeasurement(profile, iso)).toEqual({ ok: true, value: null });
    }
  });

  it('propagates a repository failure', async () => {
    const h = createEvalHarness();
    h.calibration.latestMeasurement = () =>
      Promise.resolve(err(appError('external_failed', 'down')));
    expect(await h.scorer.calibratedMeasurement('p', h.clock.now().toISOString())).toMatchObject({
      ok: false,
      error: { code: 'external_failed' },
    });
  });
});
