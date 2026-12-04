// SPDX-License-Identifier: Apache-2.0
// Closed AppError vocabulary. Expected failures use Result rather than throwing.

/** Canonical error codes for expected failures. */
export const ERROR_CODES = [
  'validation_failed',
  'not_found',
  'conflict',
  'approval_required',
  'approval_invalid',
  'approval_used',
  'forbidden',
  'stale',
  'precondition_failed',
  'external_failed',
  'timeout',
  'unavailable',
  'rate_limited',
  'invariant_violated',
  'unsupported',
  'cancelled',
  'budget_exceeded',
  'toggle_off',
  'schema_mismatch',
  'unknown_outcome',
  'base_revision_changed',
  'payload_hash_mismatch',
  'ground_truth_changed',
  'changeset_pending',
  'unsupported_in_none_mode',
  'workspace_mismatch',
] as const;

/** A closed union of the canonical error codes. */
export type ErrorCode = (typeof ERROR_CODES)[number];

/** Structured expected failure carried in `Result.error`. */
export interface AppError {
  readonly code: ErrorCode;
  readonly message: string;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly cause?: unknown;
}

const ERROR_CODE_SET: ReadonlySet<string> = new Set(ERROR_CODES);

/**
 * Builds a frozen {@link AppError}, omitting optional fields when they are undefined.
 */
export function appError(
  code: ErrorCode,
  message: string,
  details?: Readonly<Record<string, unknown>>,
  cause?: unknown,
): AppError {
  const base: AppError = { code, message };
  const withDetails = details !== undefined ? ({ ...base, details } satisfies AppError) : base;
  const complete =
    cause !== undefined ? ({ ...withDetails, cause } satisfies AppError) : withDetails;
  return Object.freeze(complete);
}

/** Returns true when `x` is a frozen-style {@link AppError} with a known {@link ErrorCode}. */
export function isAppError(x: unknown): x is AppError {
  if (x === null || typeof x !== 'object') {
    return false;
  }
  const record = x as Record<string, unknown>;
  const code = record['code'];
  const message = record['message'];
  if (typeof code !== 'string' || typeof message !== 'string') {
    return false;
  }
  return ERROR_CODE_SET.has(code);
}
