// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it, vi } from 'vitest';
import {
  evaluateRows,
  isAllowedExpression,
  main,
  parseExceptions,
  parseLicenseRows,
} from './check-oss-licenses.mjs';

const row = (license, name = 'pkg', version = '1.0.0') => ({ name, version, license });

describe('check-oss-licenses', () => {
  it('passes an OR expression when one side is allowed', () => {
    expect(isAllowedExpression('MIT OR GPL-3.0')).toBe(true);
    expect(isAllowedExpression('(MIT OR Apache-2.0)')).toBe(true);
  });

  it('fails an AND expression when one side is not allowed', () => {
    expect(isAllowedExpression('MIT AND GPL-3.0')).toBe(false);
    expect(isAllowedExpression('MIT AND (ISC OR GPL-2.0)')).toBe(true);
  });

  it('fails unlicensed, unknown and empty licences', () => {
    expect(evaluateRows([row('UNLICENSED')], [])).toHaveLength(1);
    expect(evaluateRows([row('Unknown')], [])).toHaveLength(1);
    expect(evaluateRows([row('')], [])).toHaveLength(1);
  });

  it('fails copyleft licences even when named as an exception', () => {
    const exception = { name: 'pkg', version: '1.0.0', license: 'AGPL-3.0', reason: 'x' };
    expect(evaluateRows([row('AGPL-3.0')], [exception])).toHaveLength(1);
  });

  it('accepts an exception that names the exact version and licence', () => {
    const exception = { name: 'pkg', version: '1.0.0', license: 'OFL-1.1', reason: 'font' };
    expect(evaluateRows([row('OFL-1.1')], [exception])).toEqual([]);
    expect(evaluateRows([row('OFL-1.1', 'pkg', '1.0.1')], [exception])).toHaveLength(1);
  });

  it('rejects an exception without an exact version', () => {
    const text = JSON.stringify({
      version: 1,
      entries: [{ name: 'pkg', version: '^1.0.0', license: 'OFL-1.1', reason: 'font' }],
    });
    expect(() => parseExceptions(text)).toThrow(/exact version/);
  });

  it('flattens grouped pnpm output into one row per version', () => {
    const raw = JSON.stringify({
      MIT: [{ name: 'a', versions: ['1.0.0', '2.0.0'], license: 'MIT' }],
    });
    expect(parseLicenseRows(raw)).toEqual([row('MIT', 'a', '1.0.0'), row('MIT', 'a', '2.0.0')]);
  });

  it('includes development dependencies only with the flag', () => {
    const scopes = [];
    const list = (scope) => {
      scopes.push(scope);
      return JSON.stringify({ MIT: [{ name: 'a', versions: ['1.0.0'], license: 'MIT' }] });
    };
    const empty = JSON.stringify({ version: 1, entries: [] });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(main([], { list, readExceptions: () => empty })).toBe(0);
    expect(scopes).toEqual(['prod']);
    expect(main(['--include-dev'], { list, readExceptions: () => empty })).toBe(0);
    expect(scopes).toEqual(['prod', 'prod', 'dev']);
    log.mockRestore();
  });
});
