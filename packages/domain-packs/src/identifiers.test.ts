// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { scanIdentifiers } from './identifiers';

describe('scanIdentifiers', () => {
  it('finds synthetic matches at line and column and masks the matched text', () => {
    const text = 'Contact acme.internal and ticket ACME-42 today';
    const result = scanIdentifiers(
      [{ path: 'notes.txt', text }],
      [
        { id: 'host', regex: String.raw`acme\.internal` },
        { id: 'key', regex: String.raw`ACME-\d+` },
      ],
    );
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          path: 'notes.txt',
          line: 1,
          column: 9,
          patternId: 'host',
          masked: 'a***********l',
        }),
        expect.objectContaining({
          path: 'notes.txt',
          line: 1,
          patternId: 'key',
          masked: 'A*****2',
        }),
      ]),
    );
  });

  it('terminates when a pattern can match the empty string', () => {
    const result = scanIdentifiers([{ path: 'x.txt', text: 'abc' }], [{ id: 'star', regex: 'a*' }]);
    expect(result.ok).toBe(true);
  });

  it('returns validation_failed for an invalid regex pattern', () => {
    const result = scanIdentifiers(
      [{ path: 'x.txt', text: 'hello' }],
      [{ id: 'bad', regex: '[unclosed' }],
    );
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('validation_failed');
  });
});
