// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { assertNever, invariant, InvariantError } from './assert';

describe('invariant', () => {
  it('throws InvariantError with the given message for falsy values', () => {
    const cases: unknown[] = [0, '', null, undefined, false];
    for (const value of cases) {
      expect(() => invariant(value, 'bad condition')).toThrow(InvariantError);
      expect(() => invariant(value, 'bad condition')).toThrow('bad condition');
    }
  });

  it('passes for truthy values', () => {
    expect(() => invariant(true, 'should not throw')).not.toThrow();
    expect(() => invariant(1, 'should not throw')).not.toThrow();
    expect(() => invariant('ok', 'should not throw')).not.toThrow();
    expect(() => invariant({}, 'should not throw')).not.toThrow();
  });
});

describe('assertNever', () => {
  it('throws InvariantError naming the unexpected value', () => {
    expect(() => assertNever('surprise' as never)).toThrow(InvariantError);
    expect(() => assertNever('surprise' as never)).toThrow(/Unexpected value: "surprise"/);
  });
});

describe('InvariantError', () => {
  it("is an instance of Error with name 'InvariantError'", () => {
    const error = new InvariantError('test');
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('InvariantError');
  });
});
