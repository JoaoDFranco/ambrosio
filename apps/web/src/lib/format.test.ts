// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import {
  formatCost,
  formatDateTime,
  formatDuration,
  formatPercent,
  formatRelative,
  formatTokens,
} from './format';

describe('formatDuration', () => {
  it('produces exact strings for boundary values', () => {
    expect(formatDuration(850)).toBe('850 ms');
    expect(formatDuration(42_000)).toBe('42 s');
    expect(formatDuration(185_000)).toBe('3 min 05 s');
    expect(formatDuration(7_800_000)).toBe('2 h 10 min');
    expect(formatDuration(Number.NaN)).toBe('—');
    expect(formatDuration(-1)).toBe('—');
  });
});

describe('formatCost', () => {
  it('formats USD with two decimals and sub-cent amounts', () => {
    expect(formatCost(1.234)).toBe('$1.23');
    expect(formatCost(0.005)).toBe('<$0.01');
    expect(formatCost(Number.POSITIVE_INFINITY)).toBe('—');
  });
});

describe('formatTokens', () => {
  it('formats compact token counts at boundaries', () => {
    expect(formatTokens(950)).toBe('950');
    expect(formatTokens(1200)).toBe('1.2k');
    expect(formatTokens(3_400_000)).toBe('3.4M');
  });
});

describe('formatRelative', () => {
  it('uses the injected now for relative phrasing', () => {
    const now = new Date('2026-06-15T12:00:00.000Z');
    const recent = '2026-06-15T11:55:00.000Z';
    expect(formatRelative(recent, now)).toBe('5 min ago');

    const yesterday = '2026-06-14T15:00:00.000Z';
    expect(formatRelative(yesterday, now)).toBe('yesterday');
  });
});

describe('invalid input', () => {
  it('renders the placeholder for bad ISO strings and null ratios', () => {
    const now = new Date('2026-01-01T00:00:00.000Z');
    expect(formatRelative('not-a-date', now)).toBe('—');
    expect(formatDateTime('bad', now)).toBe('—');
    expect(formatPercent(null)).toBe('—');
  });
});
