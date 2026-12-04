// SPDX-License-Identifier: Apache-2.0
import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { sha256Hex } from './sha256';

function referenceHex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

describe('FIPS 180-4 vectors', () => {
  it('matches empty string, abc and the 448-bit message', () => {
    expect(sha256Hex('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(sha256Hex('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
    const msg448 = 'abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq';
    expect(sha256Hex(msg448)).toBe(
      '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1',
    );
  });

  it('matches the one-million-a vector', () => {
    const million = 'a'.repeat(1_000_000);
    expect(sha256Hex(million)).toBe(
      'cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0',
    );
  });
});

describe('padding and UTF-8 byte inputs', () => {
  const lengths = [55, 56, 63, 64, 65] as const;

  it('string and equivalent UTF-8 Uint8Array inputs give identical digests at boundary lengths', () => {
    for (const length of lengths) {
      const text = 'a'.repeat(length);
      const bytes = new TextEncoder().encode(text);
      const expected = referenceHex(bytes);
      expect(sha256Hex(text)).toBe(expected);
      expect(sha256Hex(bytes)).toBe(expected);
    }
  });

  it('55-, 56-, 63-, 64- and 65-byte inputs match fixed reference digests', () => {
    const expected: Record<(typeof lengths)[number], string> = {
      55: referenceHex(new TextEncoder().encode('a'.repeat(55))),
      56: referenceHex(new TextEncoder().encode('a'.repeat(56))),
      63: referenceHex(new TextEncoder().encode('a'.repeat(63))),
      64: referenceHex(new TextEncoder().encode('a'.repeat(64))),
      65: referenceHex(new TextEncoder().encode('a'.repeat(65))),
    };
    for (const length of lengths) {
      expect(sha256Hex('a'.repeat(length))).toBe(expected[length]);
    }
  });

  it('does not mutate Uint8Array input', () => {
    const bytes = new Uint8Array([97, 98, 99]);
    const copy = Uint8Array.from(bytes);
    sha256Hex(bytes);
    expect(bytes).toEqual(copy);
  });
});
