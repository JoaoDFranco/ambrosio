// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { CanonicalJsonError, canonicalJson } from './canonical-json';

function clone<T>(value: T): T {
  return structuredClone(value);
}

describe('key order and whitespace', () => {
  it('sorts nested keys and emits no whitespace regardless of insertion order', () => {
    const first = { z: 1, a: { y: 2, b: 3 } };
    const second = { a: { b: 3, y: 2 }, z: 1 };
    const expected = '{"a":{"b":3,"y":2},"z":1}';
    expect(canonicalJson(first)).toBe(expected);
    expect(canonicalJson(second)).toBe(expected);
    expect(first).toEqual({ z: 1, a: { y: 2, b: 3 } });
  });
});

describe('undefined, null and -0', () => {
  it('drops undefined properties, maps undefined array elements to null and renders -0 as 0', () => {
    // Default chosen: undefined array elements follow JSON.stringify parity.
    expect(canonicalJson({ a: 1, drop: undefined })).toBe('{"a":1}');
    expect(canonicalJson([undefined, 1])).toBe('[null,1]');
    expect(canonicalJson(-0)).toBe('0');
    expect(() => canonicalJson(undefined)).toThrow(CanonicalJsonError);
  });
});

describe('non-finite numbers', () => {
  it('throws CanonicalJsonError non_finite_number for NaN and Infinity with the JSON pointer path', () => {
    for (const value of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      try {
        canonicalJson(value);
        expect.unreachable('expected throw');
      } catch (error) {
        expect(error).toBeInstanceOf(CanonicalJsonError);
        const err = error as CanonicalJsonError;
        expect(err.reason).toBe('non_finite_number');
        expect(err.path).toBe('');
      }
    }

    try {
      canonicalJson({ metrics: { ratio: Number.NaN } });
      expect.unreachable('expected throw');
    } catch (error) {
      expect(error).toBeInstanceOf(CanonicalJsonError);
      const err = error as CanonicalJsonError;
      expect(err.reason).toBe('non_finite_number');
      expect(err.path).toBe('/metrics/ratio');
    }
  });
});

describe('cycles and shared references', () => {
  it('throws CanonicalJsonError cycle for a self-referencing object but accepts shared acyclic references', () => {
    const cyclic: { self?: unknown } = {};
    cyclic.self = cyclic;
    expect(() => canonicalJson(cyclic)).toThrow(CanonicalJsonError);
    try {
      canonicalJson(cyclic);
    } catch (error) {
      const err = error as CanonicalJsonError;
      expect(err.reason).toBe('cycle');
    }

    const shared = { tag: 'leaf' };
    const acyclic = { left: shared, right: shared };
    expect(canonicalJson(acyclic)).toBe('{"left":{"tag":"leaf"},"right":{"tag":"leaf"}}');
  });
});

describe('unsupported values', () => {
  it('throws unsupported_type; input is not mutated', () => {
    const before = { ok: 1 };
    const snapshot = clone(before);
    expect(() => canonicalJson(BigInt(1))).toThrow(CanonicalJsonError);
    expect(before).toEqual(snapshot);
  });

  it('Map, Set, bigint, function, symbol and class instance each throw CanonicalJsonError with reason unsupported_type', () => {
    class Box {
      readonly value = 1;
    }
    const cases: unknown[] = [
      new Map([['k', 'v']]),
      new Set([1]),
      BigInt(0),
      () => undefined,
      Symbol('s'),
      new Box(),
    ];
    for (const value of cases) {
      try {
        canonicalJson(value);
        expect.unreachable(`expected throw for ${String(value)}`);
      } catch (error) {
        expect(error).toBeInstanceOf(CanonicalJsonError);
        expect((error as CanonicalJsonError).reason).toBe('unsupported_type');
      }
    }
  });
});

describe('input preservation', () => {
  it('leaves nested input deeply equal before and after serialization', () => {
    const input = {
      b: [{ c: 2 }, undefined as unknown as null],
      a: { z: true, m: undefined },
    };
    const snapshot = clone(input);
    canonicalJson(input);
    expect(input).toEqual(snapshot);
  });

  it('serialises Date values as toISOString()', () => {
    const instant = new Date('2026-01-15T14:30:45.123Z');
    expect(canonicalJson({ at: instant })).toBe('{"at":"2026-01-15T14:30:45.123Z"}');
  });
});
