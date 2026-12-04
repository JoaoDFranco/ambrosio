// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it, vi } from 'vitest';

import { InvariantError } from './assert';
import { appError } from './errors';
import { andThen, collectResults, err, isErr, isOk, mapResult, ok, unwrap } from './result';

describe('ok and err', () => {
  it('build the discriminated union and isOk/isErr narrow it', () => {
    const success = ok(42);
    expect(success).toEqual({ ok: true, value: 42 });
    expect(isOk(success)).toBe(true);
    if (isOk(success)) {
      expect(success.value).toBe(42);
    }

    const failure = err(appError('not_found', 'missing'));
    expect(failure.ok).toBe(false);
    expect(isErr(failure)).toBe(true);
    if (isErr(failure)) {
      expect(failure.error.code).toBe('not_found');
    }
  });
});

describe('mapResult and andThen', () => {
  it('skip the callback and return the same error reference on err', () => {
    const error = appError('conflict', 'dup');
    const failure = err(error);
    const mapFn = vi.fn((value: number) => value + 1);
    const andFn = vi.fn(() => ok('next'));

    const mapped = mapResult(failure, mapFn);
    expect(mapped).toBe(failure);
    expect(mapFn).not.toHaveBeenCalled();

    const chained = andThen(failure, andFn);
    expect(chained).toBe(failure);
    expect(andFn).not.toHaveBeenCalled();
  });

  it('call callbacks only on ok results', () => {
    const mapped = mapResult(ok(1), (value) => value + 1);
    expect(mapped).toEqual(ok(2));

    const chained = andThen(ok(1), (value) => ok(String(value)));
    expect(chained).toEqual(ok('1'));
  });
});

describe('collectResults', () => {
  it('keeps order, returns ok([]) for empty input and returns the first error', () => {
    expect(collectResults([])).toEqual(ok([]));

    const ordered = collectResults([ok(1), ok(2), ok(3)]);
    expect(ordered).toEqual(ok([1, 2, 3]));

    const first = appError('validation_failed', 'bad');
    const second = appError('conflict', 'later');
    const firstErr = err(first);
    const short = collectResults([ok(1), firstErr, err(second)]);
    expect(short).toBe(firstErr);
  });
});

describe('unwrap', () => {
  it('throws InvariantError carrying the AppError code for an err result', () => {
    const appErr = appError('forbidden', 'denied');
    const failure = err(appErr);
    expect(() => unwrap(failure)).toThrow(InvariantError);
    try {
      unwrap(failure);
    } catch (caught) {
      expect(caught).toBeInstanceOf(InvariantError);
      const error = caught as InvariantError;
      expect(error.message).toContain('forbidden');
      expect(error.message).toContain('denied');
      expect(error.cause).toEqual(appErr);
    }
  });

  it('returns the value for ok', () => {
    expect(unwrap(ok('value'))).toBe('value');
  });
});
