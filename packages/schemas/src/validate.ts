// SPDX-License-Identifier: Apache-2.0
// Compiled TypeBox validators returning kernel Results with readable issue paths.

import { appError, type AppError, err, ok, type Result } from '@ambrosio/kernel';
import { TypeCompiler, type TypeCheck } from '@sinclair/typebox/compiler';
import { ValueErrorType, type ValueError } from '@sinclair/typebox/errors';
import type { Static, TSchema } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';

/** Limits how many field issues are returned so large payloads stay readable. */
export const MAX_VALIDATION_ISSUES = 20 as const;

export type ValidationIssue = {
  readonly path: string;
  readonly message: string;
};

export type Validator<T> = {
  check(value: unknown): value is T;
  validate(value: unknown): Result<T, AppError>;
};

const validatorCache = new WeakMap<TSchema, Validator<Static<TSchema>>>();

function normalizePath(path: string | undefined): string {
  return path ?? '';
}

type VariantScore = {
  readonly rootMismatches: number;
  readonly discriminatorMismatches: number;
  readonly errorCount: number;
  readonly deepest: number;
};

function pathDepth(path: string): number {
  return path.split('/').filter((segment) => segment.length > 0).length;
}

function scoreVariantErrors(unionPath: string, errors: readonly ValueError[]): VariantScore {
  const unionDepth = pathDepth(unionPath);
  let rootMismatches = 0;
  let discriminatorMismatches = 0;
  let deepest = 0;
  for (const error of errors) {
    const depth = pathDepth(error.path);
    if (error.path === unionPath) {
      rootMismatches += 1;
    } else if (error.type === ValueErrorType.Literal && depth === unionDepth + 1) {
      discriminatorMismatches += 1;
    }
    deepest = Math.max(deepest, depth);
  }
  return { rootMismatches, discriminatorMismatches, errorCount: errors.length, deepest };
}

/** Prefers variants whose shape and literal tags match, then fewer issues, then deeper ones. */
function isBetterScore(candidate: VariantScore, best: VariantScore | undefined): boolean {
  if (best === undefined) {
    return true;
  }
  if (candidate.rootMismatches !== best.rootMismatches) {
    return candidate.rootMismatches < best.rootMismatches;
  }
  if (candidate.discriminatorMismatches !== best.discriminatorMismatches) {
    return candidate.discriminatorMismatches < best.discriminatorMismatches;
  }
  if (candidate.errorCount !== best.errorCount) {
    return candidate.errorCount < best.errorCount;
  }
  return candidate.deepest > best.deepest;
}

function variantErrors(iterator: Iterable<ValueError>): ValueError[] {
  const errors: ValueError[] = [];
  for (const error of iterator) {
    errors.push(error);
  }
  return errors;
}

function closestUnionVariantErrors(error: ValueError): readonly ValueError[] | undefined {
  if (error.type !== ValueErrorType.Union || error.errors.length === 0) {
    return undefined;
  }
  let best: ValueError[] | undefined;
  let bestScore: VariantScore | undefined;
  for (const variantIterator of error.errors) {
    const nested = variantErrors(variantIterator);
    const score = scoreVariantErrors(error.path, nested);
    if (isBetterScore(score, bestScore)) {
      bestScore = score;
      best = nested;
    }
  }
  return best !== undefined && best.length > 0 ? best : undefined;
}

function pushIssue(issues: ValidationIssue[], path: string, message: string): void {
  issues.push({ path: normalizePath(path), message });
}

function collectIssues(error: ValueError, issues: ValidationIssue[]): void {
  if (issues.length >= MAX_VALIDATION_ISSUES) {
    return;
  }
  const variantErrorsList = closestUnionVariantErrors(error);
  if (variantErrorsList !== undefined) {
    for (const nested of variantErrorsList) {
      collectIssues(nested, issues);
      if (issues.length >= MAX_VALIDATION_ISSUES) {
        return;
      }
    }
    return;
  }
  pushIssue(issues, error.path, error.message);
}

type Checker = {
  Check(value: unknown): boolean;
  Errors(value: unknown): Iterable<ValueError>;
};

/**
 * Compiled checkers generate code at runtime, which a page under a strict content security
 * policy may not do. When compilation is refused, the interpreted checker gives the same answers.
 */
function buildChecker(schema: TSchema): Checker {
  try {
    const compiled: TypeCheck<TSchema> = TypeCompiler.Compile(schema);
    return compiled;
  } catch (cause) {
    if (cause instanceof EvalError) {
      return {
        Check: (value) => Value.Check(schema, value),
        Errors: (value) => Value.Errors(schema, value),
      };
    }
    throw cause;
  }
}

function issuesFromChecker(compiled: Checker, value: unknown): readonly ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  for (const error of compiled.Errors(value)) {
    collectIssues(error, issues);
    if (issues.length >= MAX_VALIDATION_ISSUES) {
      break;
    }
  }
  return issues;
}

function validationError(
  schema: TSchema,
  issues: readonly ValidationIssue[],
  extra?: Readonly<Record<string, unknown>>,
): AppError {
  const schemaId = typeof schema.$id === 'string' ? schema.$id : undefined;
  const details: Record<string, unknown> = { issues: [...issues], ...extra };
  if (schemaId !== undefined) {
    details['schemaId'] = schemaId;
  }
  return appError('validation_failed', 'Validation failed', details);
}

/** Compiles a TypeBox schema once and caches the validator by schema object identity. */
export function compileValidator<T extends TSchema>(schema: T): Validator<Static<T>> {
  const cached = validatorCache.get(schema);
  if (cached !== undefined) {
    return cached;
  }
  const compiled = buildChecker(schema);
  const validator: Validator<Static<T>> = {
    check(value: unknown): value is Static<T> {
      return compiled.Check(value);
    },
    validate(value: unknown): Result<Static<T>, AppError> {
      if (compiled.Check(value)) {
        return ok(value);
      }
      return err(validationError(schema, issuesFromChecker(compiled, value)));
    },
  };
  validatorCache.set(schema, validator);
  return validator;
}

/** Validates a value against a schema without coercion or mutation. */
export function validate<T extends TSchema>(
  schema: T,
  value: unknown,
): Result<Static<T>, AppError> {
  return compileValidator(schema).validate(value);
}

/** Parses JSON text then validates against the schema without throwing. */
export function parseJson<T extends TSchema>(schema: T, text: string): Result<Static<T>, AppError> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return err(
      appError('validation_failed', 'JSON parse failed', {
        issues: [{ path: '', message: 'Invalid JSON syntax' }],
      }),
    );
  }
  return validate(schema, parsed);
}

/** Validates YAML-decoded data; optional source (e.g. path) is attached on failure. */
export function parseYamlInput<T extends TSchema>(
  schema: T,
  data: unknown,
  source?: string,
): Result<Static<T>, AppError> {
  const result = validate(schema, data);
  if (result.ok || source === undefined) {
    return result;
  }
  const details = { ...(result.error.details ?? {}), source };
  return err({ ...result.error, details });
}
