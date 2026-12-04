// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { ok } from '@ambrosio/kernel';

import {
  aggregateRun,
  assertEvalCaseOrigin,
  caseFromPostMergeBug,
  caseFromRevert,
  caseFromVerdict,
  checkNoRegression,
  combineRubricScores,
  evaluatePromotion,
  gradeCase,
  PROMOTION_PASS_THRESHOLD,
  RUBRIC_PASS_THRESHOLD,
  validateEvalCase,
  validateEvalInputRef,
  type EvalCase,
  type EvalRunRecord,
} from './evaluation';
import type { SchemaValidator } from './graders';

const noopValidator: SchemaValidator = () => ok(undefined);

const baseCase: EvalCase = {
  id: 'seed-1',
  blueprintKey: 'reviewer',
  inputRef: 'evals/seed.yaml',
  expected: true,
  graders: [{ kind: 'exact' }],
  origin: 'seeded',
};

describe('validateEvalInputRef', () => {
  it('rejects empty, multi-line and oversized input_ref pointers', () => {
    expect(validateEvalInputRef('').ok).toBe(false);
    expect(validateEvalInputRef('evals/a\nb.yaml').ok).toBe(false);
    expect(validateEvalInputRef(`evals/${'x'.repeat(600)}.yaml`).ok).toBe(false);
    expect(validateEvalInputRef('evals/ok.yaml').ok).toBe(true);
  });
});

describe('validateEvalCase', () => {
  it('rejects a case with no graders', () => {
    const result = validateEvalCase({ ...baseCase, graders: [] });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('validation_failed');
    }
  });

  it('rejects a case whose grader kind is not recognised at runtime', () => {
    const result = validateEvalCase({
      ...baseCase,
      graders: [{ kind: 'not-a-grader' } as unknown as EvalCase['graders'][number]],
    });
    expect(result.ok).toBe(false);
  });
});

describe('checkNoRegression', () => {
  it('blocks publishing when a previously passing case fails in the candidate run', () => {
    const previous: EvalRunRecord = {
      summary: { score: 1, passedCases: 1, failedCases: 0, total: 1 },
      cases: [{ caseId: 'c1', passed: true, score: 1 }],
    };
    const candidate: EvalRunRecord = {
      summary: { score: 0, passedCases: 0, failedCases: 1, total: 1 },
      cases: [{ caseId: 'c1', passed: false, score: 0 }],
    };
    const result = checkNoRegression(previous, candidate);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('precondition_failed');
      expect(result.error.details).toMatchObject({ regressedCaseIds: ['c1'] });
    }
  });

  it('blocks publishing when aggregate score regresses and lists cases whose scores dropped', () => {
    const previous: EvalRunRecord = {
      summary: { score: 1, passedCases: 1, failedCases: 0, total: 1 },
      cases: [{ caseId: 'c1', passed: true, score: 1 }],
    };
    const candidate: EvalRunRecord = {
      summary: { score: 0.5, passedCases: 1, failedCases: 0, total: 1 },
      cases: [{ caseId: 'c1', passed: true, score: 0.5 }],
    };
    const result = checkNoRegression(previous, candidate);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('precondition_failed');
      expect(result.error.details).toMatchObject({ regressedCaseIds: ['c1'] });
    }
  });
});

describe('evaluatePromotion', () => {
  const passingRun = (score: number): EvalRunRecord => ({
    summary: { score, passedCases: 1, failedCases: 0, total: 1 },
    cases: [{ caseId: 'seed-1', passed: true, score }],
  });

  it('requires both bag runs to meet the threshold and rejects empty catalogues', () => {
    expect(evaluatePromotion(passingRun(1), passingRun(1), []).passed).toBe(false);

    const below = passingRun(PROMOTION_PASS_THRESHOLD - 0.01);
    expect(evaluatePromotion(below, passingRun(1), [baseCase]).passed).toBe(false);
    expect(evaluatePromotion(passingRun(1), below, [baseCase]).passed).toBe(false);

    expect(evaluatePromotion(passingRun(1), passingRun(1), [baseCase]).passed).toBe(true);
  });

  it('rejects promotion when a revert-origin case fails in either bag run', () => {
    const revertCase = caseFromRevert({
      ...baseCase,
      id: 'rev-1',
      reason: 'regression',
      linkedRunId: 'run-1',
    });
    const failingRevert: EvalRunRecord = {
      summary: { score: 1, passedCases: 0, failedCases: 1, total: 1 },
      cases: [{ caseId: 'rev-1', passed: false, score: 0 }],
    };
    expect(evaluatePromotion(failingRevert, passingRun(1), [revertCase, baseCase]).passed).toBe(
      false,
    );
  });
});

describe('aggregateRun', () => {
  it('computes the same mean score regardless of case result order', () => {
    const a = { caseId: 'a', passed: true, score: 0.5 };
    const b = { caseId: 'b', passed: true, score: 1 };
    const forward = aggregateRun([a, b]);
    const reverse = aggregateRun([b, a]);
    expect(forward).toEqual(reverse);
    expect(forward.score).toBe(0.75);
    expect(forward.total).toBe(2);
  });
});

describe('case factories', () => {
  it('builds verdict, revert and post-merge bug cases with allowed origins', () => {
    const verdict = caseFromVerdict({
      id: 'v1',
      blueprintKey: 'reviewer',
      inputRef: 'evals/v.yaml',
      expected: {},
      graders: [{ kind: 'exact' }],
      verdict: 'accepted',
    });
    expect(verdict.origin).toBe('verdict');
    expect(verdict.details).toMatchObject({ kind: 'verdict', verdict: 'accepted' });

    const revert = caseFromRevert({
      id: 'r1',
      blueprintKey: 'reviewer',
      inputRef: 'evals/r.yaml',
      expected: {},
      graders: [{ kind: 'exact' }],
      reason: 'behaviour regression',
      linkedRunId: 'run-revert-1',
    });
    expect(revert.origin).toBe('revert');
    expect(revert.details).toMatchObject({
      kind: 'revert',
      linkedRunId: 'run-revert-1',
    });

    const bug = caseFromPostMergeBug({
      id: 'b1',
      blueprintKey: 'reviewer',
      inputRef: 'evals/b.yaml',
      expected: {},
      graders: [{ kind: 'exact' }],
      linkedRunId: 'run-99',
    });
    expect(bug.origin).toBe('revert');
    expect(bug.details).toMatchObject({ kind: 'post_merge_bug', linkedRunId: 'run-99' });
  });
});

describe('combineRubricScores', () => {
  it('skips rubric scoring when a human label is present', () => {
    const evalCase: EvalCase = {
      ...baseCase,
      graders: [{ kind: 'exact' }, { kind: 'rubric', rubricRef: 'rubrics/x.yaml' }],
    };
    const graded = gradeCase(evalCase, true, noopValidator, { kind: 'pass' });
    const combined = combineRubricScores(graded, [0], { kind: 'pass' });
    expect(combined.ok).toBe(true);
    if (combined.ok) {
      expect(combined.value.passed).toBe(true);
      expect(combined.value.score).toBe(1);
    }
  });

  it('fails when a rubric score is below the pass threshold', () => {
    const evalCase: EvalCase = {
      ...baseCase,
      graders: [{ kind: 'exact' }, { kind: 'rubric', rubricRef: 'rubrics/x.yaml' }],
    };
    const graded = gradeCase(evalCase, true, noopValidator);
    const below = RUBRIC_PASS_THRESHOLD - 0.01;
    const combined = combineRubricScores(graded, [below]);
    expect(combined.ok).toBe(true);
    if (combined.ok) {
      expect(combined.value.passed).toBe(false);
    }
  });
});

describe('gradeCase human label override', () => {
  it('lets a human fail label override a passing rubric path when deterministic checks pass', () => {
    const evalCase: EvalCase = {
      ...baseCase,
      graders: [{ kind: 'exact' }, { kind: 'rubric', rubricRef: 'rubrics/x.yaml' }],
    };
    const graded = gradeCase(evalCase, true, noopValidator, { kind: 'fail' });
    expect(graded.deterministicResults[0]?.passed).toBe(true);
    expect(graded.passed).toBe(false);
  });
});

describe('assertEvalCaseOrigin', () => {
  it('accepts every declared origin without throwing', () => {
    expect(() => assertEvalCaseOrigin('seeded')).not.toThrow();
    expect(() => assertEvalCaseOrigin('verdict')).not.toThrow();
    expect(() => assertEvalCaseOrigin('revert')).not.toThrow();
  });
});
