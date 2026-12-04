// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';

import { sandboxRunHex } from './eval';

describe('sandbox run hex', () => {
  it('has 32 hex characters and no hyphen for a uuid', () => {
    const hex = sandboxRunHex('0F8FAD5B-D9CB-469F-A165-70867728950E');
    expect(hex).toBe('0f8fad5bd9cb469fa16570867728950e');
    expect(hex).toMatch(/^[0-9a-f]{32}$/);
  });

  it('refuses a value that is not a uuid', () => {
    expect(() => sandboxRunHex('run-1; drop schema')).toThrow();
    expect(() => sandboxRunHex('')).toThrow();
  });
});
