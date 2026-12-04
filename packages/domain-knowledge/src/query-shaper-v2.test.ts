// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import {
  buildHardFilters,
  parseAsOf,
  passesHardFilters,
  retrievalCacheKey,
  shapeQuery,
  type FilterableUnit,
  type HardFilterSpec,
  type ShapeQueryInput,
  type ShapedQuery,
} from './query-shaper-v2';

const NOW = '2026-07-01T10:00:00.000Z';

function shape(overrides: Partial<ShapeQueryInput> = {}): ShapedQuery {
  const result = shapeQuery({
    raw: 'how does retryPolicy use max_attempts',
    scopeTokens: [],
    semantic: true,
    baseCommitSha: null,
    baseCommitAt: null,
    now: NOW,
    ...overrides,
  });
  if (!result.ok) {
    throw new Error(result.error.message);
  }
  return result.value;
}

describe('shapeQuery', () => {
  it('splits camel case and snake case identifiers into extra lexical queries', () => {
    const shaped = shape();
    expect(shaped.lex).toEqual([
      'how does retryPolicy use max_attempts',
      'retry policy',
      'max attempts',
    ]);
  });

  it('appends scope tokens, removes duplicates and caps sub-queries at four', () => {
    const shaped = shape({ scopeTokens: ['billing', 'billing', 'ledger', 'extra'] });
    expect(shaped.lex).toHaveLength(4);
    expect(shaped.lex[3]).toBe('billing');
  });

  it('emits a vector query only when semantic search is on', () => {
    expect(shape({ semantic: true }).vec).toEqual(['how does retryPolicy use max_attempts']);
    expect(shape({ semantic: false }).vec).toEqual([]);
  });

  it('extracts sorted unique concepts without stop words or short words', () => {
    expect(shape().concepts).toEqual(['attempts', 'max', 'policy', 'retry', 'use']);
  });

  it('rejects an empty query', () => {
    const result = shapeQuery({
      raw: '  ',
      scopeTokens: [],
      semantic: false,
      baseCommitSha: null,
      baseCommitAt: null,
      now: NOW,
    });
    expect(result.ok).toBe(false);
  });

  it('uses an explicit month with month precision', () => {
    const shaped = shape({ raw: 'pricing as of 2026-06' });
    expect(shaped.asOf).toEqual({
      iso: '2026-06-01T00:00:00.000Z',
      precision: 'month',
      source: 'explicit',
    });
  });

  it('uses year precision for a bare year phrase', () => {
    expect(shape({ raw: 'what shipped in 2025' }).asOf.precision).toBe('year');
  });

  it('defaults to the base commit time and then to the clock', () => {
    const base = shape({ baseCommitAt: '2026-05-02T08:00:00Z', baseCommitSha: 'a'.repeat(40) });
    expect(base.asOf).toEqual({
      iso: '2026-05-02T08:00:00.000Z',
      precision: 'instant',
      source: 'base_commit',
    });
    expect(shape().asOf).toEqual({ iso: NOW, precision: 'instant', source: 'clock' });
  });

  it('keeps the cache key stable and sensitive to the base commit', () => {
    const first = shape({ baseCommitSha: 'a'.repeat(40) });
    expect(shape({ baseCommitSha: 'a'.repeat(40) }).cacheKey).toBe(first.cacheKey);
    expect(shape({ baseCommitSha: 'b'.repeat(40) }).cacheKey).not.toBe(first.cacheKey);
    expect(shape().cacheKey).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('parseAsOf', () => {
  it('recognises day, bare year, instant and ignores plain text', () => {
    expect(parseAsOf('as of 2026-06-15')?.precision).toBe('day');
    expect(parseAsOf('as of 2024')?.precision).toBe('year');
    expect(parseAsOf('at 2026-06-15T10:00:00Z ok')?.precision).toBe('instant');
    expect(parseAsOf('as of 2026-13')).toBeNull();
    expect(parseAsOf('nothing here')).toBeNull();
  });
});

describe('retrievalCacheKey', () => {
  const base = {
    queryKey: 'q',
    workspaceId: 'w',
    classificationCeiling: 'internal',
    watermark: 4,
    epoch: 1,
    asOf: { iso: NOW, precision: 'instant', source: 'clock' },
  } as const;

  it('changes when the epoch moves without the watermark moving', () => {
    expect(retrievalCacheKey(base)).toBe(retrievalCacheKey({ ...base }));
    expect(retrievalCacheKey({ ...base, epoch: 2 })).not.toBe(retrievalCacheKey(base));
  });
});

const spec: HardFilterSpec = buildHardFilters({
  workspaceId: 'ws',
  brainScopes: ['team:core'],
  classificationCeiling: 'internal',
  watermark: 10,
  asOf: { iso: '2026-06-01T00:00:00.000Z', precision: 'month' },
});

const goodUnit: FilterableUnit = {
  id: 'u',
  workspaceId: 'ws',
  brainScope: 'personal',
  effectiveClassification: 'internal',
  status: 'accepted',
  flags: [],
  changeset: { published: true, watermark: 10 },
  validFrom: { value: '2026-01-01', precision: 'day' },
  validTo: null,
};

describe('hard filters', () => {
  it('expands the as-of month into a range', () => {
    expect(spec.asOfStart).toBe('2026-06-01T00:00:00.000Z');
    expect(spec.asOfEnd).toBe('2026-07-01T00:00:00.000Z');
  });

  it('passes a unit meeting every condition', () => {
    expect(passesHardFilters(goodUnit, spec)).toBe(true);
  });

  it('blocks a foreign workspace unless its scope is mounted', () => {
    expect(passesHardFilters({ ...goodUnit, workspaceId: 'other' }, spec)).toBe(false);
    expect(
      passesHardFilters({ ...goodUnit, workspaceId: 'other', brainScope: 'team:core' }, spec),
    ).toBe(true);
  });

  it('blocks units above the classification ceiling', () => {
    expect(passesHardFilters({ ...goodUnit, effectiveClassification: 'confidential' }, spec)).toBe(
      false,
    );
  });

  it('blocks units that are not accepted', () => {
    expect(passesHardFilters({ ...goodUnit, status: 'proposed' }, spec)).toBe(false);
  });

  it('blocks units flagged as having withdrawn upstream support', () => {
    expect(passesHardFilters({ ...goodUnit, flags: ['[UPSTREAM SUPPORT WITHDRAWN]'] }, spec)).toBe(
      false,
    );
  });

  it('blocks staged changesets and changesets beyond the watermark', () => {
    expect(
      passesHardFilters({ ...goodUnit, changeset: { published: false, watermark: 1 } }, spec),
    ).toBe(false);
    expect(
      passesHardFilters({ ...goodUnit, changeset: { published: true, watermark: 11 } }, spec),
    ).toBe(false);
  });

  it('never blocks on flags that only describe confidence or staleness', () => {
    expect(passesHardFilters({ ...goodUnit, flags: ['[STALE]', '[DISPUTED]'] }, spec)).toBe(true);
  });

  it('honours month-precision validity boundaries', () => {
    expect(
      passesHardFilters({ ...goodUnit, validFrom: { value: '2026-07', precision: 'month' } }, spec),
    ).toBe(true);
    expect(
      passesHardFilters({ ...goodUnit, validFrom: { value: '2026-08', precision: 'month' } }, spec),
    ).toBe(false);
    expect(
      passesHardFilters({ ...goodUnit, validTo: { value: '2026-05', precision: 'month' } }, spec),
    ).toBe(false);
    expect(
      passesHardFilters({ ...goodUnit, validTo: { value: '2026-06', precision: 'month' } }, spec),
    ).toBe(true);
  });
});
