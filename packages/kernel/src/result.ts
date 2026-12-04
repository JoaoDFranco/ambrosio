// SPDX-License-Identifier: Apache-2.0
// Result helpers for expected failures; programmer errors throw instead.

import { InvariantError } from './assert';
import type { AppError } from './errors';

/** Success or expected failure without throwing. */
export type Result<T, E = AppError> =
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: E };

/** Wraps a successful value in {@link Result}. */
export function ok<T>(value: T): Result<T, never> {
  return { ok: true, value };
}

/** Wraps an expected failure in {@link Result}. */
export function err<E>(error: E): Result<never, E> {
  return { ok: false, error };
}

/** Narrows {@link Result} to its ok branch. */
export function isOk<T, E>(
  result: Result<T, E>,
): result is { readonly ok: true; readonly value: T } {
  return result.ok;
}

/** Narrows {@link Result} to its err branch. */
export function isErr<T, E>(
  result: Result<T, E>,
): result is { readonly ok: false; readonly error: E } {
  return !result.ok;
}

/** Maps the ok value; preserves the original error reference on err. */
export function mapResult<T, E, U>(result: Result<T, E>, fn: (value: T) => U): Result<U, E> {
  if (!result.ok) {
    return result;
  }
  return ok(fn(result.value));
}

/** Chains ok results; preserves the original error reference on err. */
export function andThen<T, E, U, F>(
  result: Result<T, E>,
  fn: (value: T) => Result<U, F>,
): Result<U, E | F> {
  if (!result.ok) {
    return result;
  }
  return fn(result.value);
}

/**
 * Returns the ok value; throws {@link InvariantError} for err (programmer error only).
 */
export function unwrap<T, E extends { readonly code: string; readonly message: string }>(
  result: Result<T, E>,
): T {
  if (result.ok) {
    return result.value;
  }
  const { code, message } = result.error;
  throw new InvariantError(`${code}: ${message}`, { cause: result.error });
}

/** Collects ok values in order, or the first err in input order. */
export function collectResults<T, E>(results: readonly Result<T, E>[]): Result<T[], E> {
  if (results.length === 0) {
    return ok([]);
  }
  const values: T[] = [];
  for (const result of results) {
    if (!result.ok) {
      return result;
    }
    values.push(result.value);
  }
  return ok(values);
}
