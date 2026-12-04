// SPDX-License-Identifier: Apache-2.0
import { appError, err, ok } from '@ambrosio/kernel';
import { describe, expect, it } from 'vitest';

import {
  AC_COVERAGE_PASS_THRESHOLD,
  gradeAcCoverage,
  gradeContains,
  gradeDeterministic,
  gradeExact,
  gradeJsonSchema,
  gradeRegex,
  REGEX_FLAG_ALLOWLIST,
  type GraderSpec,
  type SchemaValidator,
} from './graders';
import { gradeCase, type EvalCase } from './evaluation';

const noopValidator: SchemaValidator = () => ok(undefined);

describe('gradeExact', () => {
  it('treats object key order as irrelevant via canonical JSON', () => {
    const result = gradeExact({ b: 1, a: 2 }, { a: 2, b: 1 });
    expect(result.passed).toBe(true);
    expect(result.score).toBe(1);
  });
});

describe('gradeRegex and gradeJsonSchema', () => {
  it('returns passed false for a malformed regex pattern', () => {
    const spec = { kind: 'regex' as const, pattern: '[', flags: 'i' };
    const result = gradeRegex(spec, 'text');
    expect(result.passed).toBe(false);
    expect(result.score).toBe(0);
  });

  it('returns passed false when the schema validator rejects an unknown schema id', () => {
    const validator: SchemaValidator = (schemaId) =>
      err(appError('validation_failed', 'Unknown schema', { schemaId }));
    const spec = { kind: 'json_schema' as const, schemaId: 'missing.schema' };
    const result = gradeJsonSchema(spec, { ok: true }, validator);
    expect(result.passed).toBe(false);
    expect(result.detail).toMatchObject({ schemaId: 'missing.schema' });
  });
});

describe('gradeAcCoverage', () => {
  it('scores covered criteria over total and fails below the exported threshold', () => {
    const spec = {
      kind: 'ac_coverage' as const,
      acceptanceCriteriaIds: ['ac-a', 'ac-b', 'ac-c', 'ac-d', 'ac-e'],
    };
    const partial = gradeAcCoverage(spec, { notes: ['ac-a', 'ac-b'] });
    expect(partial.score).toBe(0.4);
    expect(partial.passed).toBe(false);
    expect(partial.score).toBeLessThan(AC_COVERAGE_PASS_THRESHOLD);

    const full = gradeAcCoverage(spec, {
      body: 'ac-a ac-b ac-c ac-d ac-e',
    });
    expect(full.score).toBe(1);
    expect(full.passed).toBe(true);
  });

  it('fails when the ticket spec lists zero acceptance criteria', () => {
    const result = gradeAcCoverage(
      { kind: 'ac_coverage', acceptanceCriteriaIds: [] },
      { any: 'output' },
    );
    expect(result.passed).toBe(false);
    expect(result.score).toBe(0);
  });
});

describe('gradeCase rubric ordering', () => {
  const evalCase: EvalCase = {
    id: 'case-1',
    blueprintKey: 'reviewer',
    inputRef: 'evals/one.yaml',
    expected: { status: 'ok' },
    graders: [{ kind: 'exact' }, { kind: 'rubric', rubricRef: 'rubrics/quality.yaml' }],
    origin: 'seeded',
  };

  it('emits rubric requests after deterministic graders without rescuing a failure', () => {
    const graded = gradeCase(evalCase, { status: 'bad' }, noopValidator);
    expect(graded.deterministicResults).toHaveLength(1);
    expect(graded.deterministicResults[0]?.passed).toBe(false);
    expect(graded.rubricRequests).toHaveLength(1);
    expect(graded.rubricRequests[0]?.rubricRef).toBe('rubrics/quality.yaml');
    expect(graded.passed).toBe(false);
  });
});

describe('gradeContains', () => {
  it('finds a required substring in string output', () => {
    const result = gradeContains({ kind: 'contains', needle: 'needle' }, 'hay needle stack');
    expect(result.passed).toBe(true);
  });
});

describe('REGEX_FLAG_ALLOWLIST', () => {
  it('exports a non-empty allowlist for regex compilation', () => {
    expect(REGEX_FLAG_ALLOWLIST.has('i')).toBe(true);
  });
});

describe('gradeDeterministic', () => {
  it('routes exact specs through canonical comparison', () => {
    const spec: GraderSpec = { kind: 'exact' };
    const result = gradeDeterministic(spec, {
      expected: 1,
      output: 1,
      schemaValidator: noopValidator,
    });
    expect(result.passed).toBe(true);
  });
});
