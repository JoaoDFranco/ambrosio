// SPDX-License-Identifier: Apache-2.0
import type { AllenRelation } from '@ambrosio/schemas';
import { describe, expect, it } from 'vitest';

import { classifyUpdate, type Candidate, type Neighbour } from './update-classifier';

const same = (a: string, b: string): boolean => a === b;

const neighbour = (overrides: Partial<Neighbour> = {}): Neighbour => ({
  unitId: 'u1',
  rev: 1,
  assertion: 'timeout',
  value: '30s',
  originKeys: ['origin-a'],
  scope: 'acme/svc',
  validFrom: '2024-01-01',
  validTo: null,
  ordering: null,
  lockedT1: false,
  ...overrides,
});

const candidate = (overrides: Partial<Candidate> = {}): Candidate => ({
  assertion: 'timeout',
  value: '30s',
  originKey: 'origin-b',
  scope: 'acme/svc',
  validFrom: '2024-06-01',
  validTo: null,
  ordering: null,
  sameAuthorEdit: false,
  ...overrides,
});

describe('classifyUpdate', () => {
  it('adds when there is no neighbour', () => {
    expect(classifyUpdate(candidate(), [], same).cls).toBe('ADD');
  });

  it('reports a duplicate for the same origin and prefers it over corroboration', () => {
    const result = classifyUpdate(candidate({ originKey: 'origin-a' }), [neighbour()], same);
    expect(result).toMatchObject({ cls: 'DUPLICATE', riskClass: 'A', targetUnitId: 'u1' });
  });

  it('corroborates a new origin stating the same assertion over overlapping time', () => {
    const result = classifyUpdate(candidate(), [neighbour()], same);
    expect(result).toMatchObject({ cls: 'CORROBORATE', riskClass: 'B' });
  });

  it('does nothing when an equivalent assertion exists and no evidence is added', () => {
    expect(classifyUpdate(candidate({ originKey: '' }), [neighbour()], same).cls).toBe('NOOP');
  });

  it('contests a newer chat against an older checked unit without ordering', () => {
    const result = classifyUpdate(candidate({ value: '60s' }), [neighbour()], same);
    expect(result).toMatchObject({ cls: 'CONTEST', riskClass: 'C' });
  });

  it('supersedes when schema versions are strictly ordered', () => {
    const result = classifyUpdate(
      candidate({ value: '60s', ordering: { field: 'schema-version', value: '2.10' } }),
      [neighbour({ ordering: { field: 'schema-version', value: '2.9' } })],
      same,
    );
    expect(result).toMatchObject({ cls: 'SUPERSEDE', riskClass: 'C', targetUnitId: 'u1' });
  });

  it('contests when the candidate is older on the declared ordering', () => {
    const result = classifyUpdate(
      candidate({ value: '60s', ordering: { field: 'decision-date', value: '2023-01-01' } }),
      [neighbour({ ordering: { field: 'decision-date', value: '2024-01-01' } })],
      same,
    );
    expect(result.cls).toBe('CONTEST');
  });

  it('contests when orderings are on different fields', () => {
    const result = classifyUpdate(
      candidate({ value: '60s', ordering: { field: 'decision-date', value: '2025-01-01' } }),
      [neighbour({ ordering: { field: 'schema-version', value: '1' } })],
      same,
    );
    expect(result.cls).toBe('CONTEST');
  });

  it('ignores neighbours whose time does not overlap and adds instead', () => {
    const result = classifyUpdate(
      candidate({ value: '60s', validFrom: '2025-01-01' }),
      [neighbour({ validFrom: '2020-01-01', validTo: '2021-01-01' })],
      same,
    );
    expect(result.cls).toBe('ADD');
  });

  it('turns a change touching a locked principle into a question', () => {
    const result = classifyUpdate(
      candidate({ value: '60s', ordering: { field: 'schema-version', value: '9' } }),
      [neighbour({ lockedT1: true, ordering: { field: 'schema-version', value: '1' } })],
      same,
    );
    expect(result).toMatchObject({
      cls: 'CONTEST',
      riskClass: 'C',
      reason: 'locked principle; question only',
    });
  });

  it('updates when the author edits their own proposed text', () => {
    const result = classifyUpdate(
      candidate({ value: '45s', originKey: 'origin-a', sameAuthorEdit: true }),
      [neighbour()],
      same,
    );
    expect(result).toMatchObject({ cls: 'UPDATE', riskClass: 'B' });
  });

  it('turns corroboration of a locked principle into a question', () => {
    const result = classifyUpdate(candidate(), [neighbour({ lockedT1: true })], same);
    expect(result).toMatchObject({ cls: 'CONTEST', reason: 'locked principle; question only' });
  });

  it('turns a duplicate of a locked principle into a question', () => {
    const result = classifyUpdate(
      candidate({ originKey: 'origin-a' }),
      [neighbour({ lockedT1: true })],
      same,
    );
    expect(result.cls).toBe('CONTEST');
  });

  it('contests a conflict from another origin before treating an own-text edit as an update', () => {
    const result = classifyUpdate(
      candidate({ value: '45s', originKey: 'origin-a', sameAuthorEdit: true }),
      [neighbour({ unitId: 'own' }), neighbour({ unitId: 'other', originKeys: ['origin-z'] })],
      same,
    );
    expect(result).toMatchObject({ cls: 'CONTEST', targetUnitId: 'other' });
  });

  it('does not update own text in a scope that does not overlap', () => {
    const result = classifyUpdate(
      candidate({ value: '45s', originKey: 'origin-a', sameAuthorEdit: true, scope: 'acme/other' }),
      [neighbour()],
      same,
    );
    expect(result.cls).toBe('ADD');
  });

  it('does not update own text outside the neighbour time range', () => {
    const result = classifyUpdate(
      candidate({
        value: '45s',
        originKey: 'origin-a',
        sameAuthorEdit: true,
        validFrom: '2026-01-01',
      }),
      [neighbour({ validFrom: '2020-01-01', validTo: '2021-12' })],
      same,
    );
    expect(result.cls).toBe('ADD');
  });

  it('supersedes only when every conflicting neighbour is strictly older', () => {
    const ordering = (value: string) => ({ field: 'schema-version' as const, value });
    const older = neighbour({ unitId: 'old', ordering: ordering('1') });
    const newer = neighbour({ unitId: 'new', ordering: ordering('3') });
    const both = classifyUpdate(
      candidate({ value: '60s', ordering: ordering('2') }),
      [older, newer],
      same,
    );
    expect(both.cls).toBe('CONTEST');
    const onlyOlder = classifyUpdate(
      candidate({ value: '60s', ordering: ordering('2') }),
      [older, neighbour({ unitId: 'old2', ordering: ordering('1.5') })],
      same,
    );
    expect(onlyOlder.cls).toBe('CONTEST');
    const singleOlder = classifyUpdate(
      candidate({ value: '60s', ordering: ordering('2') }),
      [older],
      same,
    );
    expect(singleOlder.cls).toBe('SUPERSEDE');
  });

  it('treats a coarse bound as covering its whole period when checking overlap', () => {
    const result = classifyUpdate(
      candidate({ value: '60s', validFrom: '2024-06-15' }),
      [neighbour({ validFrom: '2024-01', validTo: '2024-06' })],
      same,
    );
    expect(result.cls).toBe('CONTEST');
    const after = classifyUpdate(
      candidate({ value: '60s', validFrom: '2024-07-01' }),
      [neighbour({ validFrom: '2024-01', validTo: '2024-06' })],
      same,
    );
    expect(after.cls).toBe('ADD');
  });
});

describe('classifyUpdate with an interval relation', () => {
  type Bounds = { readonly validFrom: string | null; readonly validTo: string | null };
  const ms = (value: string | null, open: number): number =>
    value === null ? open : Date.parse(value);
  const relate = (a: Bounds, b: Bounds): AllenRelation => {
    const as = ms(a.validFrom, Number.NEGATIVE_INFINITY);
    const bs = ms(b.validFrom, Number.NEGATIVE_INFINITY);
    const ae = ms(a.validTo, Number.POSITIVE_INFINITY);
    const be = ms(b.validTo, Number.POSITIVE_INFINITY);
    if (ae < bs) return 'before';
    if (ae === bs) return 'meets';
    if (be < as) return 'after';
    if (be === as) return 'met_by';
    return as === bs && ae === be ? 'equals' : as < bs ? 'overlaps' : 'overlapped_by';
  };
  const ordered = (value: string): { field: 'schema-version'; value: string } => ({
    field: 'schema-version',
    value,
  });

  it('supersedes when intervals meet and the ordering proves the candidate is later', () => {
    const result = classifyUpdate(
      candidate({
        value: '60s',
        validFrom: '2024-06-01',
        validTo: null,
        ordering: ordered('2'),
      }),
      [
        neighbour({
          validFrom: '2024-01-01',
          validTo: '2024-06-01',
          ordering: ordered('1'),
        }),
      ],
      same,
      relate,
    );
    expect(result.cls).toBe('SUPERSEDE');
  });

  it('adds when sequential intervals carry no ordering proof', () => {
    const result = classifyUpdate(
      candidate({ value: '60s', validFrom: '2024-07-01' }),
      [neighbour({ validFrom: '2024-01-01', validTo: '2024-06-01' })],
      same,
      relate,
    );
    expect(result.cls).toBe('ADD');
  });

  it('contests overlapping intervals even when the ordering proves the candidate is later', () => {
    const result = classifyUpdate(
      candidate({ value: '60s', ordering: ordered('2') }),
      [neighbour({ ordering: ordered('1') })],
      same,
      relate,
    );
    expect(result.cls).toBe('CONTEST');
  });

  it('adds when overlapping intervals sit in disjoint scopes', () => {
    const result = classifyUpdate(
      candidate({ value: '60s', scope: 'acme/other' }),
      [neighbour()],
      same,
      relate,
    );
    expect(result.cls).toBe('ADD');
  });
});
