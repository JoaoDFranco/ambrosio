// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { isErr, isOk } from './result';
import { addDays, addMinutes, diffMinutes, isBefore, parseIso, toIso } from './time';

describe('toIso', () => {
  it('renders a fixed instant as UTC with milliseconds and Z', () => {
    const instant = new Date(Date.UTC(2026, 0, 15, 14, 30, 45, 123));
    expect(toIso(instant)).toBe('2026-01-15T14:30:45.123Z');
  });

  it('throws InvariantError for Invalid Date', () => {
    expect(() => toIso(new Date(Number.NaN))).toThrow(/Invalid Date/);
  });
});

describe('parseIso', () => {
  it('accepts Z and offset forms and round-trips through toIso', () => {
    const zulu = parseIso('2026-06-01T00:00:00.000Z');
    expect(isOk(zulu)).toBe(true);
    if (zulu.ok) {
      expect(toIso(zulu.value)).toBe('2026-06-01T00:00:00.000Z');
    }

    const offset = parseIso('2026-06-01T05:30:00+05:30');
    expect(isOk(offset)).toBe(true);
    if (offset.ok) {
      expect(toIso(offset.value)).toBe('2026-06-01T00:00:00.000Z');
    }

    const negativeOffset = parseIso('2026-01-01T00:00:00-05:00');
    expect(isOk(negativeOffset)).toBe(true);
    if (negativeOffset.ok) {
      expect(toIso(negativeOffset.value)).toBe('2026-01-01T05:00:00.000Z');
    }
  });

  it('returns validation_failed for date-only, offset-less and 2026-02-30 inputs', () => {
    const cases = ['', '2026-01-01', '2026-01-01T12:00:00', '2026-02-30T00:00:00Z'];
    for (const text of cases) {
      const result = parseIso(text);
      expect(isErr(result)).toBe(true);
      if (!result.ok) {
        expect(result.error.code).toBe('validation_failed');
      }
    }
  });

  it('returns validation_failed for missing seconds and out-of-range time or offset', () => {
    const cases = [
      '2026-01-01T12:00Z',
      '2026-06-01T25:00:00Z',
      '2026-06-01T12:60:00Z',
      '2026-06-01T12:00:60Z',
      '2026-06-01T00:00:00+25:00',
      '2026-06-01T00:00:00+05:60',
    ];
    for (const text of cases) {
      const result = parseIso(text);
      expect(isErr(result)).toBe(true);
      if (!result.ok) {
        expect(result.error.code).toBe('validation_failed');
      }
    }
  });
});

describe('time arithmetic', () => {
  it('addMinutes/addDays do not mutate input; diffMinutes truncates toward zero; isBefore is strict', () => {
    const base = new Date(Date.UTC(2026, 5, 10, 12, 0, 0, 0));
    const baseMs = base.getTime();

    const plusMinutes = addMinutes(base, 90);
    expect(base.getTime()).toBe(baseMs);
    expect(plusMinutes.getTime()).toBe(baseMs + 90 * 60_000);

    const minusMinutes = addMinutes(base, -30);
    expect(minusMinutes.getTime()).toBe(baseMs - 30 * 60_000);

    const plusDays = addDays(base, 2);
    expect(base.getTime()).toBe(baseMs);
    expect(plusDays.getTime()).toBe(baseMs + 2 * 86_400_000);

    expect(diffMinutes(new Date(baseMs + 90_000), base)).toBe(1);
    expect(diffMinutes(new Date(baseMs - 90_000), base)).toBe(-1);

    const same = new Date(baseMs);
    expect(isBefore(base, same)).toBe(false);
    expect(isBefore(base, plusMinutes)).toBe(true);
    expect(isBefore(plusMinutes, base)).toBe(false);
  });
});
