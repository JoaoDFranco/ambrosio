// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { appError, ERROR_CODES, isAppError } from './errors';

const PRIOR_ERROR_CODES = [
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
] as const;

const NEW_ERROR_CODES = [
  'base_revision_changed',
  'payload_hash_mismatch',
  'ground_truth_changed',
  'changeset_pending',
  'unsupported_in_none_mode',
  'workspace_mismatch',
] as const;

describe('ERROR_CODES', () => {
  it('contains exactly the 26 canonical error codes with no duplicates', () => {
    expect(ERROR_CODES).toHaveLength(26);
    expect([...ERROR_CODES]).toEqual([...PRIOR_ERROR_CODES, ...NEW_ERROR_CODES]);
    expect(new Set(ERROR_CODES).size).toBe(26);
  });

  it('accepts each appended code as a known AppError code', () => {
    for (const code of NEW_ERROR_CODES) {
      expect(isAppError(appError(code, 'message'))).toBe(true);
    }
  });
});

describe('appError', () => {
  it('omits undefined details and cause and returns a frozen object', () => {
    const minimal = appError('not_found', 'missing');
    expect(Object.isFrozen(minimal)).toBe(true);
    expect(minimal).toEqual({ code: 'not_found', message: 'missing' });
    expect('details' in minimal).toBe(false);
    expect('cause' in minimal).toBe(false);

    const withDetails = appError('conflict', 'dup', { id: '1' });
    expect(Object.isFrozen(withDetails)).toBe(true);
    expect(withDetails.details).toEqual({ id: '1' });
    expect('cause' in withDetails).toBe(false);

    const withCause = appError('external_failed', 'down', undefined, new Error('root'));
    expect(Object.isFrozen(withCause)).toBe(true);
    expect('details' in withCause).toBe(false);
    expect(withCause.cause).toBeInstanceOf(Error);
  });
});

describe('isAppError', () => {
  it('rejects null, plain Error, unknown codes and non-string messages', () => {
    expect(isAppError(null)).toBe(false);
    expect(isAppError(new Error('nope'))).toBe(false);
    expect(isAppError({ code: 'not_a_code', message: 'x' })).toBe(false);
    expect(isAppError({ code: 'not_found', message: 42 })).toBe(false);
    expect(isAppError(appError('not_found', 'ok'))).toBe(true);
  });
});
