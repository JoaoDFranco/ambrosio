// SPDX-License-Identifier: Apache-2.0
import { ALLEN_RELATIONS, type AllenRelation } from '@ambrosio/schemas';
import { describe, expect, it } from 'vitest';

import { inverse, makeInterval, overlapsInTime, relate, type Interval } from './allen-13-relations';
import { normalizeTemporal } from './temporal-normalizer';

function iv(start: number, end: number | null): Interval {
  const made = makeInterval(start, end, 'instant');
  if (!made.ok) {
    throw new Error(made.error.message);
  }
  return made.value;
}

describe('relate', () => {
  const cases: readonly (readonly [AllenRelation, Interval, Interval])[] = [
    ['before', iv(0, 2), iv(5, 8)],
    ['meets', iv(0, 5), iv(5, 8)],
    ['overlaps', iv(0, 6), iv(5, 8)],
    ['starts', iv(5, 6), iv(5, 8)],
    ['during', iv(6, 7), iv(5, 8)],
    ['finishes', iv(6, 8), iv(5, 8)],
    ['equals', iv(5, 8), iv(5, 8)],
    ['after', iv(10, 12), iv(5, 8)],
    ['met_by', iv(8, 12), iv(5, 8)],
    ['overlapped_by', iv(7, 12), iv(5, 8)],
    ['started_by', iv(5, 12), iv(5, 8)],
    ['contains', iv(4, 12), iv(5, 8)],
    ['finished_by', iv(4, 8), iv(5, 8)],
  ];

  it.each(cases)('classifies %s', (expected, a, b) => {
    expect(relate(a, b)).toBe(expected);
  });

  it('covers all thirteen relations in the examples', () => {
    expect(new Set(cases.map((c) => c[0]))).toEqual(new Set(ALLEN_RELATIONS));
  });

  it('inverts relation when arguments swap over seeded random pairs', () => {
    let seed = 12345;
    const next = (): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed;
    };
    const random = (): Interval => {
      const start = next() % 20;
      const end = start + 1 + (next() % 10);
      return iv(start, next() % 7 === 0 ? null : end);
    };
    for (let i = 0; i < 500; i += 1) {
      const a = random();
      const b = random();
      const r = relate(a, b);
      expect(ALLEN_RELATIONS).toContain(r);
      expect(inverse(r)).toBe(relate(b, a));
      expect(inverse(inverse(r))).toBe(r);
    }
  });

  it('handles open-ended intervals', () => {
    expect(relate(iv(0, null), iv(5, null))).toBe('finished_by');
    expect(relate(iv(5, null), iv(5, null))).toBe('equals');
    expect(relate(iv(0, 3), iv(5, null))).toBe('before');
    expect(relate(iv(7, null), iv(5, 9))).toBe('overlapped_by');
  });

  it('truncates to the coarser precision of the pair', () => {
    const anchor = { createdAt: '2026-08-01T00:00:00Z' };
    const month = normalizeTemporal('2026-07', anchor);
    const day = normalizeTemporal('2026-07-15', anchor);
    expect(month.ok && day.ok).toBe(true);
    if (month.ok && day.ok) {
      expect(relate(month.value, day.value)).toBe('equals');
      const other = normalizeTemporal('2026-08-02', anchor);
      expect(other.ok && relate(day.value, other.value)).toBe('before');
    }
  });

  it('rejects an empty or inverted interval', () => {
    expect(makeInterval(5, 5, 'day').ok).toBe(false);
    expect(makeInterval(5, 1, 'day').ok).toBe(false);
  });

  it('flags overlapping relations only', () => {
    expect(overlapsInTime('overlaps')).toBe(true);
    expect(overlapsInTime('contains')).toBe(true);
    expect(overlapsInTime('meets')).toBe(false);
    expect(overlapsInTime('after')).toBe(false);
  });
});

describe('normalizeTemporal', () => {
  const anchor = {
    createdAt: '2026-07-15T12:30:00Z',
    versionEpochs: new Map([['v4.2', '2026-03-01']]),
  };
  const iso = (ms: number | null | undefined): string | null =>
    ms === null || ms === undefined ? null : new Date(ms).toISOString();

  it('reads years, months, days and instants', () => {
    const year = normalizeTemporal('2026', anchor);
    expect(year.ok && [iso(year.value.start), iso(year.value.end), year.value.precision]).toEqual([
      '2026-01-01T00:00:00.000Z',
      '2027-01-01T00:00:00.000Z',
      'year',
    ]);
    const day = normalizeTemporal('2026-07-15', anchor);
    expect(day.ok && day.value.precision).toBe('day');
    const instant = normalizeTemporal('2026-07-15T10:00:00Z', anchor);
    expect(instant.ok && instant.value.precision).toBe('instant');
    expect(normalizeTemporal('2026-02-30', anchor).ok).toBe(false);
    expect(normalizeTemporal('2026-13', anchor).ok).toBe(false);
  });

  it('reads a quarter at month precision', () => {
    const q = normalizeTemporal('2026-Q3', anchor);
    expect(q.ok && [iso(q.value.start), iso(q.value.end), q.value.precision]).toEqual([
      '2026-07-01T00:00:00.000Z',
      '2026-10-01T00:00:00.000Z',
      'month',
    ]);
  });

  it('anchors relative phrases to createdAt', () => {
    const cases: readonly (readonly [string, string, string])[] = [
      ['today', '2026-07-15', '2026-07-16'],
      ['yesterday', '2026-07-14', '2026-07-15'],
      ['3 days ago', '2026-07-12', '2026-07-13'],
      ['last week', '2026-07-06', '2026-07-13'],
      ['last month', '2026-06-01', '2026-07-01'],
      ['next quarter', '2026-10-01', '2027-01-01'],
    ];
    for (const [phrase, start, end] of cases) {
      const r = normalizeTemporal(phrase, anchor);
      expect(r.ok && [iso(r.value.start)?.slice(0, 10), iso(r.value.end)?.slice(0, 10)]).toEqual([
        start,
        end,
      ]);
    }
  });

  it('leaves the end open after since', () => {
    const r = normalizeTemporal('since 2026-03', anchor);
    expect(r.ok && [iso(r.value.start)?.slice(0, 10), r.value.end]).toEqual(['2026-03-01', null]);
  });

  it('resolves a known version epoch and rejects an unknown one', () => {
    const known = normalizeTemporal('v4.2', anchor);
    expect(known.ok && [iso(known.value.start)?.slice(0, 10), known.value.end]).toEqual([
      '2026-03-01',
      null,
    ]);
    const unknown = normalizeTemporal('v9.9', anchor);
    expect(!unknown.ok && unknown.error.code).toBe('validation_failed');
  });

  it('rejects unreadable text and an invalid anchor', () => {
    expect(normalizeTemporal('soonish', anchor).ok).toBe(false);
    expect(normalizeTemporal('today', { createdAt: 'nope' }).ok).toBe(false);
  });
});
