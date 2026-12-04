// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';

import {
  ContinualMatrixService,
  accuracyOfLastRow,
  backwardTransfer,
  countFlips,
  exactBinomialTwoSided,
  flakyQuestionIds,
  forwardTransfer,
  mcnemar,
  type MatrixRow,
} from './continual-matrix';
import { EVAL_TEST_CTX } from './testing/deps';
import { makeGoldenQuestion } from './testing/fixtures';
import { createEvalHarness } from './testing/harness';

const ids = ['a', 'b', 'c', 'd'];

describe('transfer measures over a three-run fixture', () => {
  const rows: MatrixRow[] = [
    { a: 1, b: 0, c: 0, d: 1 },
    { a: 1, b: 1, c: 0, d: 0 },
    { a: 1, b: 1, c: 1, d: 0 },
  ];

  it('reports the accuracy of the last row', () => {
    expect(accuracyOfLastRow(rows, ids)).toBe(0.75);
  });

  it('reports backward transfer over the questions once solved as the drop from their best run', () => {
    // a stays solved (0), b was solved before and still is (0), d was solved in run one and lost (-1).
    expect(backwardTransfer(rows, ids)).toBeCloseTo(-1 / 3, 10);
  });

  it('reports forward transfer against the no-memory row', () => {
    const noMemory: MatrixRow = { a: 1, b: 0, c: 0, d: 0 };
    expect(forwardTransfer(rows, noMemory, ids)).toBe(0.5);
  });

  it('reports null where there is nothing to average', () => {
    expect(accuracyOfLastRow([], ids)).toBeNull();
    expect(accuracyOfLastRow(rows, [])).toBeNull();
    expect(backwardTransfer([rows[0] as MatrixRow], ids)).toBeNull();
    expect(forwardTransfer([], {}, ids)).toBeNull();
  });
});

describe('flaky questions', () => {
  it('counts flips between known values and skips runs without the question', () => {
    expect(countFlips([1, 0, 1, 0])).toBe(3);
    expect(countFlips([1, undefined, 1, 0])).toBe(1);
    expect(countFlips([undefined, undefined])).toBe(0);
  });

  it('flags a question with three flips in the last ten runs and no other', () => {
    const history = [1, 0, 1, 0, 1, 1, 1, 1, 1, 1];
    const rows = history.map<MatrixRow>((value, index) => ({
      flaky: value as 0 | 1,
      steady: index < 5 ? 1 : 0,
    }));
    expect(flakyQuestionIds(rows)).toEqual(['flaky']);
  });

  it('ignores flips older than the ten-run window', () => {
    const history = [1, 0, 1, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1];
    const rows = history.map<MatrixRow>((value) => ({ q: value as 0 | 1 }));
    expect(flakyQuestionIds(rows)).toEqual([]);
  });
});

describe('paired comparison', () => {
  function rowsFor(gained: number, lost: number, same: number): [MatrixRow, MatrixRow, string[]] {
    const first: Record<string, 0 | 1> = {};
    const second: Record<string, 0 | 1> = {};
    const questionIds: string[] = [];
    let index = 0;
    for (let i = 0; i < gained; i += 1, index += 1) {
      first[`q${index}`] = 0;
      second[`q${index}`] = 1;
      questionIds.push(`q${index}`);
    }
    for (let i = 0; i < lost; i += 1, index += 1) {
      first[`q${index}`] = 1;
      second[`q${index}`] = 0;
      questionIds.push(`q${index}`);
    }
    for (let i = 0; i < same; i += 1, index += 1) {
      first[`q${index}`] = 1;
      second[`q${index}`] = 1;
      questionIds.push(`q${index}`);
    }
    return [first, second, questionIds];
  }

  it('computes the two-sided exact binomial probability', () => {
    expect(exactBinomialTwoSided(0, 0)).toBe(1);
    expect(exactBinomialTwoSided(5, 10)).toBe(1);
    expect(exactBinomialTwoSided(0, 10)).toBeCloseTo(2 / 1024, 12);
    expect(exactBinomialTwoSided(2, 10)).toBeCloseTo((2 * (1 + 10 + 45)) / 1024, 12);
  });

  it('uses the exact test below 25 discordant pairs', () => {
    const [first, second, questionIds] = rowsFor(10, 1, 50);
    const result = mcnemar(first, second, questionIds);
    expect(result.method).toBe('exact');
    expect(result).toMatchObject({ gained: 10, lost: 1, significant: true });
  });

  it('uses the continuity-corrected chi-square from 25 discordant pairs', () => {
    const [first, second, questionIds] = rowsFor(20, 5, 100);
    const result = mcnemar(first, second, questionIds);
    expect(result.method).toBe('chi-square');
    if (result.method === 'chi-square') {
      expect(result.statistic).toBeCloseTo((15 - 1) ** 2 / 25, 10);
      expect(result.significant).toBe(true);
    }
  });

  it('does not call a balanced split significant', () => {
    const [first, second, questionIds] = rowsFor(13, 12, 10);
    const result = mcnemar(first, second, questionIds);
    expect(result).toMatchObject({ method: 'chi-square', significant: false });
  });

  it('skips questions missing from either row', () => {
    const result = mcnemar({ a: 0 }, { b: 1 }, ['a', 'b']);
    expect(result).toMatchObject({ method: 'exact', gained: 0, lost: 0, significant: false });
  });
});

describe('matrix report', () => {
  function seed(h: ReturnType<typeof createEvalHarness>, count: number): void {
    for (let n = 1; n <= count; n += 1) {
      h.questions.seed(makeGoldenQuestion({ n }));
    }
  }

  function matrixOf(
    questionIds: readonly string[],
    values: readonly (readonly (0 | 1)[])[],
  ): { runId: string; row: MatrixRow }[] {
    return values.map((runValues, runIndex) => ({
      runId: `run-${runIndex}`,
      row: Object.fromEntries(questionIds.map((id, index) => [id, runValues[index] as 0 | 1])),
    }));
  }

  it('reports accuracy and transfer over the confirmed questions without a significance test below 200', async () => {
    const h = createEvalHarness();
    seed(h, 3);
    const questionIds = h.questions.all().map((question) => question.id);
    h.runs.seedMatrix(
      matrixOf(questionIds, [
        [1, 0, 0],
        [1, 1, 0],
      ]),
    );
    const service = new ContinualMatrixService(h.deps, {
      uow: h.uow,
      runs: h.runs,
      questions: h.questions,
    });
    const noMemory = Object.fromEntries(questionIds.map((id) => [id, 0 as const]));
    const result = await service.report(EVAL_TEST_CTX, { noMemory });
    expect(result).toMatchObject({
      ok: true,
      value: {
        runs: 2,
        eligibleQuestions: 3,
        backwardTransfer: 0,
        comparison: null,
        flakyQuestionIds: [],
      },
    });
    if (result.ok) {
      expect(result.value.accuracy).toBeCloseTo(2 / 3, 10);
      expect(result.value.forwardTransfer).toBeCloseTo(2 / 3, 10);
    }
  });

  it('treats the oldest stored run as the baseline when more than ten runs exist', async () => {
    const h = createEvalHarness();
    seed(h, 1);
    const question = h.questions.all()[0];
    if (question === undefined) {
      throw new Error('fixture question missing');
    }
    const rows: { runId: string; row: MatrixRow }[] = [];
    for (let index = 0; index < 11; index += 1) {
      const solved = index === 0 || (index > 0 && index < 10);
      const value: 0 | 1 = solved ? 1 : 0;
      rows.push({
        runId: `run-${index}`,
        row: { [question.id]: value },
      });
    }
    h.runs.seedMatrix(rows);
    const service = new ContinualMatrixService(h.deps, {
      uow: h.uow,
      runs: h.runs,
      questions: h.questions,
    });
    const result = await service.report(EVAL_TEST_CTX, {});
    expect(result).toMatchObject({ ok: true, value: { runs: 11, backwardTransfer: -1 } });
  });

  it('quarantines a question that flipped three times and leaves it out of the report', async () => {
    const h = createEvalHarness();
    seed(h, 2);
    const [flaky, steady] = h.questions.all();
    if (flaky === undefined || steady === undefined) {
      throw new Error('fixture questions missing');
    }
    h.runs.seedMatrix(
      [1, 0, 1, 0, 1].map((value, index) => ({
        runId: `run-${index}`,
        row: { [flaky.id]: value as 0 | 1, [steady.id]: 1 as const },
      })),
    );
    const service = new ContinualMatrixService(h.deps, {
      uow: h.uow,
      runs: h.runs,
      questions: h.questions,
    });
    const result = await service.report(EVAL_TEST_CTX, {});
    expect(result).toMatchObject({
      ok: true,
      value: { flakyQuestionIds: [flaky.id], eligibleQuestions: 1, accuracy: 1 },
    });
    expect(h.questions.find(flaky.id)?.status).toBe('quarantined');
    expect(h.questions.find(steady.id)?.status).toBe('confirmed');
  });

  it('compares the last run with the oldest above 200 confirmed questions', async () => {
    const h = createEvalHarness();
    seed(h, 201);
    const questionIds = h.questions.all().map((question) => question.id);
    const first = questionIds.map(() => 0 as const);
    const second = questionIds.map((_, index) => (index < 30 ? (1 as const) : (0 as const)));
    h.runs.seedMatrix(matrixOf(questionIds, [first, second]));
    const service = new ContinualMatrixService(h.deps, {
      uow: h.uow,
      runs: h.runs,
      questions: h.questions,
    });
    const result = await service.report(EVAL_TEST_CTX, {});
    expect(result).toMatchObject({
      ok: true,
      value: { comparison: { method: 'chi-square', gained: 30, lost: 0, significant: true } },
    });
  });

  it('reports empty figures when no run exists', async () => {
    const h = createEvalHarness();
    const service = new ContinualMatrixService(h.deps, {
      uow: h.uow,
      runs: h.runs,
      questions: h.questions,
    });
    const result = await service.report(EVAL_TEST_CTX, {});
    expect(result).toMatchObject({
      ok: true,
      value: {
        runs: 0,
        accuracy: null,
        backwardTransfer: null,
        forwardTransfer: null,
        comparison: null,
      },
    });
  });
});
