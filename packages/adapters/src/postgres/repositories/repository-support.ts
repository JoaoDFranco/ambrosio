// SPDX-License-Identifier: Apache-2.0
/**
 * Shared helpers for the PostgreSQL platform repositories: failure transport for ports that return
 * no `Result`, JSONB encoding and TypeBox decoding of stored JSON.
 */

import {
  CanonicalJsonError,
  appError,
  canonicalJson,
  decodeCursor,
  encodeCursor,
  err,
  ok,
  type CursorPosition,
  type AppError,
  type Iso8601,
  type Result,
} from '@ambrosio/kernel';
import type { Static, TSchema } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { sql } from 'kysely';

import { mapPgError } from '../db.js';

/** Carries a mapped {@link AppError} out of a repository method whose port has no `Result`. */
export class RepositoryFailure extends Error {
  readonly failure: AppError;

  constructor(failure: AppError) {
    super(failure.message, { cause: failure.cause });
    this.name = 'RepositoryFailure';
    this.failure = failure;
  }
}

/** Maps a named CHECK constraint to the failure its violation means for the caller. */
export interface ConstraintRule {
  readonly constraint: string;
  readonly code: AppError['code'];
  readonly message: string;
}

function mapWithRules(error: unknown, rules: readonly ConstraintRule[]): AppError {
  const rule = rules.find((candidate) => violatesConstraint(error, candidate.constraint));
  return rule === undefined
    ? mapPgError(error)
    : appError(rule.code, rule.message, { constraint: rule.constraint }, error);
}

/** Maps a driver error and throws it as a {@link RepositoryFailure}. */
export function throwMapped(error: unknown, rules: readonly ConstraintRule[] = []): never {
  if (error instanceof RepositoryFailure) {
    throw error;
  }
  throw new RepositoryFailure(mapWithRules(error, rules));
}

/** Throws a {@link RepositoryFailure} for an already-classified expected failure. */
export function throwFailure(code: AppError['code'], message: string): never {
  throw new RepositoryFailure(appError(code, message));
}

/** Converts a thrown value to an error `Result`, keeping classified failures as they are. */
export function errOf(error: unknown, rules: readonly ConstraintRule[] = []): Result<never> {
  if (error instanceof RepositoryFailure) {
    return err(error.failure);
  }
  return err(mapWithRules(error, rules));
}

/** Timestamp text for a row value, which the driver returns as `Date`. */
export function isoOf(value: Date | string): Iso8601 {
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

/** JSONB column value from canonical JSON text; non-canonical input is `validation_failed`. */
export function jsonbOf<T>(value: unknown): Result<T> {
  try {
    const text = canonicalJson(value);
    return ok(sql`${text}::jsonb` as unknown as T);
  } catch (error) {
    if (error instanceof CanonicalJsonError) {
      return err(appError('validation_failed', 'value is not canonical JSON'));
    }
    throw error;
  }
}

/** Validates stored JSON against a TypeBox schema; a mismatch is `schema_mismatch`. */
export function decodeStored<S extends TSchema>(
  schema: S,
  value: unknown,
  what: string,
): Result<Static<S>> {
  if (!Value.Check(schema, value)) {
    return err(appError('schema_mismatch', `stored ${what} does not match its schema`));
  }
  return ok(value);
}

/** Unwraps a decode result inside a port method that cannot return one. */
export function unwrapStored<T>(result: Result<T>): T {
  if (!result.ok) {
    throw new RepositoryFailure(result.error);
  }
  return result.value;
}

/** Returns true for a PostgreSQL error raised by exactly the named constraint. */
export function violatesConstraint(error: unknown, constraint: string): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  return (error as { constraint?: unknown }).constraint === constraint;
}

/** Decodes a list cursor into its position; an absent cursor is the first page. */
export function decodePageCursor(cursor: string | undefined): Result<CursorPosition | null> {
  if (cursor === undefined) {
    return ok(null);
  }
  return decodeCursor(cursor);
}

/** Reads one string field of a decoded cursor position, or fails with `validation_failed`. */
export function cursorText(position: CursorPosition, field: string): Result<string> {
  const value = position[field];
  return typeof value === 'string'
    ? ok(value)
    : err(appError('validation_failed', 'cursor does not belong to this list'));
}

/** Splits `limit + 1` fetched rows into one page and the cursor for the next one. */
export function pageOf<Row, Item>(
  rows: readonly Row[],
  limit: number,
  toItem: (row: Row) => Item,
  positionOf: (row: Row) => CursorPosition,
): { readonly items: readonly Item[]; readonly nextCursor: string | null } {
  const visible = rows.slice(0, limit);
  const last = visible[visible.length - 1];
  const more = rows.length > limit && last !== undefined;
  return {
    items: visible.map(toItem),
    nextCursor: more ? encodeCursor(positionOf(last)) : null,
  };
}

type SemverParts = {
  readonly core: readonly [number, number, number];
  readonly pre: readonly string[];
};

function parseSemverParts(text: string): SemverParts {
  const [withoutBuild = ''] = text.split('+');
  const [core = '', ...preParts] = withoutBuild.split('-');
  const numbers = core.split('.').map((part) => Number(part));
  return {
    core: [numbers[0] ?? 0, numbers[1] ?? 0, numbers[2] ?? 0],
    pre: preParts.length === 0 ? [] : preParts.join('-').split('.'),
  };
}

function compareIdentifier(left: string, right: string): number {
  const leftNumber = /^[0-9]+$/.test(left) ? Number(left) : null;
  const rightNumber = /^[0-9]+$/.test(right) ? Number(right) : null;
  if (leftNumber !== null && rightNumber !== null) {
    return leftNumber - rightNumber;
  }
  if (leftNumber !== null) {
    return -1;
  }
  if (rightNumber !== null) {
    return 1;
  }
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Orders two semantic versions; a release outranks its own pre-releases. */
export function compareVersions(left: string, right: string): number {
  const a = parseSemverParts(left);
  const b = parseSemverParts(right);
  for (let index = 0; index < 3; index += 1) {
    const difference = (a.core[index] ?? 0) - (b.core[index] ?? 0);
    if (difference !== 0) {
      return difference;
    }
  }
  if (a.pre.length === 0 || b.pre.length === 0) {
    return a.pre.length === b.pre.length ? 0 : a.pre.length === 0 ? 1 : -1;
  }
  const shared = Math.min(a.pre.length, b.pre.length);
  for (let index = 0; index < shared; index += 1) {
    const difference = compareIdentifier(a.pre[index] ?? '', b.pre[index] ?? '');
    if (difference !== 0) {
      return difference;
    }
  }
  return a.pre.length - b.pre.length;
}
