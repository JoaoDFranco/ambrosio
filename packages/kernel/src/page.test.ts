// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { isErr } from './result';
import { clampLimit, decodeCursor, encodeCursor, DEFAULT_PAGE_LIMIT, MAX_PAGE_LIMIT } from './page';

describe('encodeCursor and decodeCursor', () => {
  it('round-trip and are independent of key order', () => {
    const first = { z: 'last', a: 'first', n: 42, ok: true, empty: null };
    const second = { n: 42, empty: null, a: 'first', ok: true, z: 'last' };
    const encodedFirst = encodeCursor(first);
    const encodedSecond = encodeCursor(second);
    expect(encodedFirst).toBe(encodedSecond);
    expect(encodedFirst).not.toMatch(/[=+/]/);

    const decoded = decodeCursor(encodedFirst);
    expect(decoded.ok).toBe(true);
    if (decoded.ok) {
      expect(decoded.value).toEqual(first);
    }

    for (const value of ['text', 0, -1, 3.14, true, false, null] as const) {
      const position = { k: value };
      const roundTrip = decodeCursor(encodeCursor(position));
      expect(roundTrip.ok).toBe(true);
      if (roundTrip.ok) {
        expect(roundTrip.value).toEqual(position);
      }
    }
  });
});

describe('decodeCursor validation', () => {
  it('returns validation_failed for padding, bad alphabet, non-JSON and nested values', () => {
    const valid = encodeCursor({ id: 'abc' });

    for (const cursor of ['a=b', `${valid}=`, 'bad+chars', 'bad/slash', '']) {
      const result = decodeCursor(cursor);
      expect(result.ok).toBe(false);
      if (isErr(result)) {
        expect(result.error.code).toBe('validation_failed');
      }
    }

    const nestedObject = encodeCursor({ outer: { inner: 1 } } as never);
    expect(decodeCursor(nestedObject).ok).toBe(false);

    const nestedArray = btoaUnpadded('{"items":[1]}');
    const arrayResult = decodeCursor(nestedArray);
    expect(arrayResult.ok).toBe(false);
    if (isErr(arrayResult)) {
      expect(arrayResult.error.code).toBe('validation_failed');
    }

    const nonJson = bytesToBase64Url(new TextEncoder().encode('not-json'));
    expect(decodeCursor(nonJson).ok).toBe(false);

    const invalidUtf8 = bytesToBase64Url(new Uint8Array([0xff]));
    const utf8Result = decodeCursor(invalidUtf8);
    expect(utf8Result.ok).toBe(false);
  });
});

describe('clampLimit', () => {
  it('defaults to 50 and clamps to 1..200', () => {
    expect(DEFAULT_PAGE_LIMIT).toBe(50);
    expect(MAX_PAGE_LIMIT).toBe(200);
    expect(clampLimit()).toBe(50);
    expect(clampLimit(undefined)).toBe(50);
    expect(clampLimit(0)).toBe(1);
    expect(clampLimit(-5)).toBe(1);
    expect(clampLimit(1)).toBe(1);
    expect(clampLimit(200)).toBe(200);
    expect(clampLimit(999)).toBe(200);
    expect(clampLimit(10.9)).toBe(10);
  });
});

function bytesToBase64Url(bytes: Uint8Array): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  let output = '';
  for (let index = 0; index < bytes.length; index += 3) {
    const b0 = bytes[index] ?? 0;
    const b1 = bytes[index + 1];
    const b2 = bytes[index + 2];
    const triplet = (b0 << 16) | ((b1 ?? 0) << 8) | (b2 ?? 0);
    output += alphabet[(triplet >> 18) & 63];
    output += alphabet[(triplet >> 12) & 63];
    if (b1 !== undefined) {
      output += alphabet[(triplet >> 6) & 63];
    }
    if (b2 !== undefined) {
      output += alphabet[triplet & 63];
    }
  }
  return output;
}

function btoaUnpadded(text: string): string {
  return bytesToBase64Url(new TextEncoder().encode(text));
}
