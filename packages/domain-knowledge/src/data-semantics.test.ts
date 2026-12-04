// SPDX-License-Identifier: Apache-2.0
import type { DataSemantics } from '@ambrosio/schemas';
import { describe, expect, it } from 'vitest';

import { checkDataSemantics, type DataSemanticsPrompt } from './data-semantics';

const fullMetric: DataSemantics = {
  unit: 'orders',
  timeGrain: 'day',
  timeZone: 'UTC',
  defaultFilters: [],
  canonicalSource: 'warehouse.orders',
};

function prompts(result: ReturnType<typeof checkDataSemantics>): readonly DataSemanticsPrompt[] {
  if (result.ok) {
    return [];
  }
  expect(result.error.code).toBe('validation_failed');
  return (result.error.details?.['prompts'] ?? []) as readonly DataSemanticsPrompt[];
}

describe('checkDataSemantics for metric definitions', () => {
  const base = {
    flavour: 'metric-definition',
    isNewRevision: true,
    isTimeSeries: false,
    referencedNullableColumns: [],
  } as const;

  it('accepts a new metric that states every field', () => {
    expect(checkDataSemantics({ ...base, semantics: fullMetric }).ok).toBe(true);
  });

  it.each(['unit', 'timeGrain', 'timeZone', 'defaultFilters', 'canonicalSource'] as const)(
    'asks one question when %s is missing',
    (field) => {
      const semantics = Object.fromEntries(
        Object.entries(fullMetric).filter(([key]) => key !== field),
      ) as DataSemantics;
      const found = prompts(checkDataSemantics({ ...base, semantics }));
      expect(found).toHaveLength(1);
      expect(found[0]?.field).toBe(field);
      expect(found[0]?.question.length).toBeGreaterThan(0);
    },
  );

  it('asks for every missing field of an empty new metric', () => {
    expect(prompts(checkDataSemantics({ ...base, semantics: {} }))).toHaveLength(5);
  });
});

describe('checkDataSemantics for data assets', () => {
  const base = {
    flavour: 'data-asset',
    isNewRevision: true,
    isTimeSeries: false,
    referencedNullableColumns: [],
  } as const;

  it('requires a canonical source', () => {
    expect(prompts(checkDataSemantics({ ...base, semantics: {} })).map((p) => p.field)).toEqual([
      'canonicalSource',
    ]);
  });

  it('requires a time grain only for a time series', () => {
    const semantics = { canonicalSource: 'warehouse.events' };
    expect(checkDataSemantics({ ...base, semantics }).ok).toBe(true);
    expect(
      prompts(checkDataSemantics({ ...base, semantics, isTimeSeries: true })).map((p) => p.field),
    ).toEqual(['timeGrain']);
  });

  it('asks about each referenced nullable column without null semantics', () => {
    const found = prompts(
      checkDataSemantics({
        ...base,
        semantics: { canonicalSource: 'warehouse.events', nullSemantics: { amount: 'zero' } },
        referencedNullableColumns: ['amount', 'closed_at'],
      }),
    );
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ field: 'nullSemantics', column: 'closed_at' });
  });

  it('passes an existing revision without any semantics', () => {
    expect(
      checkDataSemantics({
        ...base,
        isNewRevision: false,
        semantics: {},
        isTimeSeries: true,
        referencedNullableColumns: ['amount'],
      }).ok,
    ).toBe(true);
    expect(
      checkDataSemantics({
        flavour: 'metric-definition',
        isNewRevision: false,
        semantics: {},
        isTimeSeries: false,
        referencedNullableColumns: [],
      }).ok,
    ).toBe(true);
  });
});
