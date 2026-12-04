// SPDX-License-Identifier: Apache-2.0
// Deterministic eval graders and rubric request shaping (pure, no I/O).

import {
  assertNever,
  appError,
  canonicalJson,
  err,
  ok,
  type AppError,
  type Result,
} from '@ambrosio/kernel';

export const GRADER_KINDS = [
  'exact',
  'contains',
  'json_schema',
  'regex',
  'ac_coverage',
  'rubric',
] as const;

export type GraderKind = (typeof GRADER_KINDS)[number];

export type DeterministicGraderKind = Exclude<GraderKind, 'rubric'>;

export type GraderSpec =
  | { readonly kind: 'exact' }
  | { readonly kind: 'contains'; readonly needle: string }
  | {
      readonly kind: 'json_schema';
      readonly schemaId: string;
      readonly outputPath?: string;
    }
  | {
      readonly kind: 'regex';
      readonly pattern: string;
      readonly flags?: string;
      readonly outputPath?: string;
    }
  | {
      readonly kind: 'ac_coverage';
      readonly acceptanceCriteriaIds: readonly string[];
    }
  | { readonly kind: 'rubric'; readonly rubricRef: string };

export type GradeResult = {
  readonly graderKind: GraderKind;
  readonly passed: boolean;
  readonly score: number;
  readonly detail: unknown;
};

export type SchemaValidator = (schemaId: string, value: unknown) => Result<void, AppError>;

/** Flags permitted when compiling regex graders from case data. */
export const REGEX_FLAG_ALLOWLIST: ReadonlySet<string> = new Set([
  'd',
  'g',
  'i',
  'm',
  's',
  'u',
  'y',
]);

/** Default pass threshold for acceptance-criteria coverage when the product spec is silent. */
export const AC_COVERAGE_PASS_THRESHOLD = 0.8;

export function isGraderKind(value: string): value is GraderKind {
  return (GRADER_KINDS as readonly string[]).includes(value);
}

function readPath(root: unknown, path: string | undefined): Result<unknown, AppError> {
  if (path === undefined || path.length === 0) {
    return ok(root);
  }
  const segments = path.split('.').filter((segment) => segment.length > 0);
  let current: unknown = root;
  for (const segment of segments) {
    if (current === null || typeof current !== 'object') {
      return err(
        appError('validation_failed', 'Output path is missing on the graded value', {
          path,
          segment,
        }),
      );
    }
    current = (current as Record<string, unknown>)[segment];
  }
  return ok(current);
}

function collectStringValues(value: unknown, out: Set<string>): void {
  if (typeof value === 'string') {
    out.add(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectStringValues(item, out);
    }
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const nested of Object.values(value)) {
      collectStringValues(nested, out);
    }
  }
}

type FlagParseResult =
  { readonly ok: true; readonly value: string } | { readonly ok: false; readonly error: string };

function regexFlagsAllowed(flags: string | undefined): FlagParseResult {
  if (flags === undefined || flags.length === 0) {
    return { ok: true, value: '' };
  }
  const unique = [...new Set(flags.split(''))].join('');
  for (const flag of unique) {
    if (!REGEX_FLAG_ALLOWLIST.has(flag)) {
      return { ok: false, error: `Disallowed regex flag: ${flag}` };
    }
  }
  return { ok: true, value: unique };
}

/** Compares expected and actual values using canonical JSON equality. */
export function gradeExact(expected: unknown, actual: unknown): GradeResult {
  let expectedCanonical: string;
  let actualCanonical: string;
  try {
    expectedCanonical = canonicalJson(expected);
  } catch (error) {
    return {
      graderKind: 'exact',
      passed: false,
      score: 0,
      detail: { reason: 'expected_not_canonical', error: String(error) },
    };
  }
  try {
    actualCanonical = canonicalJson(actual);
  } catch (error) {
    return {
      graderKind: 'exact',
      passed: false,
      score: 0,
      detail: { reason: 'actual_not_canonical', error: String(error) },
    };
  }
  const passed = expectedCanonical === actualCanonical;
  return {
    graderKind: 'exact',
    passed,
    score: passed ? 1 : 0,
    detail: { expected: expectedCanonical, actual: actualCanonical },
  };
}

/** Checks that the haystack contains a substring or array element. */
export function gradeContains(
  spec: Extract<GraderSpec, { kind: 'contains' }>,
  haystack: unknown,
): GradeResult {
  if (typeof haystack === 'string') {
    const passed = haystack.includes(spec.needle);
    return {
      graderKind: 'contains',
      passed,
      score: passed ? 1 : 0,
      detail: { needle: spec.needle },
    };
  }
  if (Array.isArray(haystack)) {
    const passed = haystack.some((item) => {
      if (item === spec.needle) {
        return true;
      }
      if (typeof item === 'string') {
        return item.includes(spec.needle);
      }
      try {
        return canonicalJson(item) === canonicalJson(spec.needle);
      } catch {
        return false;
      }
    });
    return {
      graderKind: 'contains',
      passed,
      score: passed ? 1 : 0,
      detail: { needle: spec.needle },
    };
  }
  return {
    graderKind: 'contains',
    passed: false,
    score: 0,
    detail: { reason: 'haystack_not_string_or_array', needle: spec.needle },
  };
}

/** Validates a value at an optional output path against an injected schema validator. */
export function gradeJsonSchema(
  spec: Extract<GraderSpec, { kind: 'json_schema' }>,
  output: unknown,
  validateSchema: SchemaValidator,
): GradeResult {
  const atPath = readPath(output, spec.outputPath);
  if (!atPath.ok) {
    return {
      graderKind: 'json_schema',
      passed: false,
      score: 0,
      detail: { reason: 'missing_output_path', path: spec.outputPath, error: atPath.error },
    };
  }
  const validated = validateSchema(spec.schemaId, atPath.value);
  if (!validated.ok) {
    return {
      graderKind: 'json_schema',
      passed: false,
      score: 0,
      detail: { schemaId: spec.schemaId, error: validated.error },
    };
  }
  return {
    graderKind: 'json_schema',
    passed: true,
    score: 1,
    detail: { schemaId: spec.schemaId },
  };
}

/** Matches output text against a case-supplied regular expression. */
export function gradeRegex(
  spec: Extract<GraderSpec, { kind: 'regex' }>,
  output: unknown,
): GradeResult {
  const flagsResult = regexFlagsAllowed(spec.flags);
  if (!flagsResult.ok) {
    return {
      graderKind: 'regex',
      passed: false,
      score: 0,
      detail: { reason: 'invalid_flags', message: flagsResult.error },
    };
  }
  let pattern: RegExp;
  try {
    pattern = new RegExp(spec.pattern, flagsResult.value);
  } catch (error) {
    return {
      graderKind: 'regex',
      passed: false,
      score: 0,
      detail: { reason: 'invalid_pattern', pattern: spec.pattern, error: String(error) },
    };
  }
  const atPath = readPath(output, spec.outputPath);
  if (!atPath.ok) {
    return {
      graderKind: 'regex',
      passed: false,
      score: 0,
      detail: { reason: 'missing_output_path', path: spec.outputPath, error: atPath.error },
    };
  }
  if (typeof atPath.value !== 'string') {
    return {
      graderKind: 'regex',
      passed: false,
      score: 0,
      detail: { reason: 'output_not_string', path: spec.outputPath },
    };
  }
  const passed = pattern.test(atPath.value);
  return {
    graderKind: 'regex',
    passed,
    score: passed ? 1 : 0,
    detail: { pattern: spec.pattern, flags: flagsResult.value },
  };
}

/** Scores how many ticket acceptance-criteria ids appear in the agent output. */
export function gradeAcCoverage(
  spec: Extract<GraderSpec, { kind: 'ac_coverage' }>,
  output: unknown,
): GradeResult {
  const total = spec.acceptanceCriteriaIds.length;
  if (total === 0) {
    return {
      graderKind: 'ac_coverage',
      passed: false,
      score: 0,
      detail: { reason: 'zero_criteria', covered: 0, total: 0 },
    };
  }
  const strings = new Set<string>();
  collectStringValues(output, strings);
  let covered = 0;
  for (const id of spec.acceptanceCriteriaIds) {
    let found = false;
    for (const value of strings) {
      if (value === id || value.includes(id)) {
        found = true;
        break;
      }
    }
    if (found) {
      covered += 1;
    }
  }
  const score = covered / total;
  const passed = score >= AC_COVERAGE_PASS_THRESHOLD;
  return {
    graderKind: 'ac_coverage',
    passed,
    score,
    detail: { covered, total, threshold: AC_COVERAGE_PASS_THRESHOLD },
  };
}

export type DeterministicGradeContext = {
  readonly expected: unknown;
  readonly output: unknown;
  readonly schemaValidator: SchemaValidator;
};

export type DeterministicGraderSpec = Exclude<GraderSpec, { kind: 'rubric' }>;

/** Runs one deterministic grader; rubric specs must not be passed here. */
export function gradeDeterministic(
  spec: DeterministicGraderSpec,
  context: DeterministicGradeContext,
): GradeResult {
  switch (spec.kind) {
    case 'exact':
      return gradeExact(context.expected, context.output);
    case 'contains':
      return gradeContains(spec, context.output);
    case 'json_schema':
      return gradeJsonSchema(spec, context.output, context.schemaValidator);
    case 'regex':
      return gradeRegex(spec, context.output);
    case 'ac_coverage':
      return gradeAcCoverage(spec, context.output);
    default:
      return assertNever(spec);
  }
}

/** Exhaustiveness helper for grader kind switches in sibling modules. */
export function assertGraderKind(kind: GraderKind): void {
  switch (kind) {
    case 'exact':
    case 'contains':
    case 'json_schema':
    case 'regex':
    case 'ac_coverage':
    case 'rubric':
      return;
    default:
      assertNever(kind);
  }
}
