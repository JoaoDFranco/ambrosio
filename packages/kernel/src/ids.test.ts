// SPDX-License-Identifier: Apache-2.0
import { describe, expect, expectTypeOf, it } from 'vitest';

import { InvariantError } from './assert';
import {
  ID_PREFIXES,
  formatPrefixedId,
  parsePrefixedId,
  type Brand,
  type IdGenerator,
  type IdKind,
} from './ids';

const RAW = '0198a3f2-7c1e-7b4d-9a10-3f5e6d7c8b9a';

describe('ids types', () => {
  it('IdGenerator and Brand expose the expected shapes', () => {
    expectTypeOf<IdGenerator>().toEqualTypeOf<{ next(): string }>();
    expectTypeOf<Brand<string, 'TicketId'>>().toMatchTypeOf<
      string & { readonly __brand: 'TicketId' }
    >();
    expectTypeOf<string>().not.toEqualTypeOf<Brand<string, 'TicketId'>>();
    expectTypeOf<Brand<string, 'TicketId'>>().not.toEqualTypeOf<string>();
  });
});

describe('ID_PREFIXES', () => {
  it('names the seven prefixes with unique values', () => {
    expect(ID_PREFIXES).toEqual({
      workspace: 'ws',
      project: 'prj',
      changeset: 'cs',
      contest: 'ctst',
      signal: 'sig',
      package: 'pkg',
      lease: 'lease',
    });
    expect(new Set(Object.values(ID_PREFIXES)).size).toBe(Object.keys(ID_PREFIXES).length);
  });
});

describe('formatPrefixedId and parsePrefixedId', () => {
  const kinds = Object.keys(ID_PREFIXES) as IdKind[];

  it('round trips every kind through the prefixed form', () => {
    for (const kind of kinds) {
      const formatted = formatPrefixedId(kind, RAW);
      expect(formatted).toBe(`${ID_PREFIXES[kind]}_${RAW}`);
      const parsed = parsePrefixedId(kind, formatted);
      expect(parsed).toEqual({ ok: true, value: RAW });
    }
  });

  it('rejects a value that carries the prefix of another kind with validation_failed', () => {
    const parsed = parsePrefixedId('project', formatPrefixedId('workspace', RAW));
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.error.code).toBe('validation_failed');
    }
  });

  it('does not confuse the changeset and contest prefixes', () => {
    const contest = formatPrefixedId('contest', RAW);
    const parsed = parsePrefixedId('changeset', contest);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) {
      expect(parsed.error.code).toBe('validation_failed');
    }
  });

  it('rejects an unprefixed value and a malformed raw part with validation_failed', () => {
    for (const value of [RAW, 'ws_', 'ws_short', 'ws_UPPERCASE-0000', `ws_${RAW}x`, `ws-${RAW}`]) {
      const parsed = parsePrefixedId('workspace', value);
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) {
        expect(parsed.error.code).toBe('validation_failed');
      }
    }
  });

  it('treats a raw part outside the allowed shape as a programmer error', () => {
    expect(() => formatPrefixedId('workspace', 'short')).toThrow(InvariantError);
    expect(() => formatPrefixedId('workspace', 'UPPERCASE-0000')).toThrow(InvariantError);
    expect(() => formatPrefixedId('workspace', 'a'.repeat(65))).toThrow(InvariantError);
    expect(() => formatPrefixedId('workspace', 'a'.repeat(8))).not.toThrow();
    expect(() => formatPrefixedId('workspace', 'a'.repeat(64))).not.toThrow();
  });
});
