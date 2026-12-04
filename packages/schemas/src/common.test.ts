// SPDX-License-Identifier: Apache-2.0
import { describe, expect, expectTypeOf, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';
import type { Static } from '@sinclair/typebox';

import {
  CSRF_HEADER_NAME,
  CursorPage,
  DEFAULT_SERVER_PORT,
  ErrorCodeSchema,
  GitShaSchema,
  Iso8601Schema,
  IsoDateSchema,
  PageQuerySchema,
  ProblemDetailsSchema,
  Sha256RefSchema,
  UnitRefSchema,
  UuidSchema,
  type Uuid,
} from './common';
import type { Page } from '@ambrosio/kernel';

describe('common primitives', () => {
  it('Uuid accepts a v7 UUID and rejects upper-case or malformed ids', () => {
    expect(Value.Check(UuidSchema, '018f1234-5678-7890-abcd-ef1234567890')).toBe(true);
    expect(Value.Check(UuidSchema, '018F1234-5678-7890-ABCD-EF1234567890')).toBe(false);
    expect(Value.Check(UuidSchema, 'not-a-uuid')).toBe(false);
  });

  it('Iso8601, Sha256Ref, GitSha and UnitRef accept valid examples and reject placeholders', () => {
    expect(Value.Check(Iso8601Schema, '2026-03-28T12:00:00Z')).toBe(true);
    expect(Value.Check(Iso8601Schema, '2026-03-28')).toBe(false);
    expect(Value.Check(Iso8601Schema, '2026-13-40T25:61:61Z')).toBe(false);

    expect(Value.Check(IsoDateSchema, '2026-03-28')).toBe(true);
    expect(Value.Check(IsoDateSchema, '2026-13-40')).toBe(false);

    const digest = 'sha256:' + 'a'.repeat(64);
    expect(Value.Check(Sha256RefSchema, digest)).toBe(true);
    expect(Value.Check(Sha256RefSchema, 'sha256:dead')).toBe(false);

    expect(Value.Check(GitShaSchema, 'a'.repeat(40))).toBe(true);
    expect(Value.Check(GitShaSchema, 'A'.repeat(40))).toBe(false);

    expect(Value.Check(UnitRefSchema, 'feature-flag@r1')).toBe(true);
    expect(Value.Check(UnitRefSchema, 'bad@r0')).toBe(false);
  });

  it('ProblemDetails requires a known ErrorCode and PageQuery rejects limit 201', () => {
    expect(
      Value.Check(ProblemDetailsSchema, {
        type: 'about:blank',
        title: 'Bad',
        status: 400,
        code: 'validation_failed',
      }),
    ).toBe(true);
    expect(
      Value.Check(ProblemDetailsSchema, {
        type: 'about:blank',
        title: 'Bad',
        status: 400,
        code: 'not_a_code',
      }),
    ).toBe(false);

    expect(Value.Check(PageQuerySchema, { limit: 200 })).toBe(true);
    expect(Value.Check(PageQuerySchema, { limit: 201 })).toBe(false);
  });

  it('CursorPage matches Page<T> and preserves nullable nextCursor', () => {
    const pageSchema = CursorPage(UuidSchema);
    type CursorPageValue = Static<typeof pageSchema>;
    expectTypeOf<CursorPageValue['items'][number]>().toEqualTypeOf<Uuid>();
    expectTypeOf<CursorPageValue['nextCursor']>().toEqualTypeOf<string | null>();
    expectTypeOf<CursorPageValue>().toMatchTypeOf<Page<Uuid>>();
    const sample: Page<string> = {
      items: ['018f1234-5678-7890-abcd-ef1234567890'],
      nextCursor: null,
    };
    expect(Value.Check(pageSchema, sample)).toBe(true);
    expect(Value.Check(pageSchema, { items: [], nextCursor: 'abc' })).toBe(true);
  });

  it('DEFAULT_SERVER_PORT and CSRF_HEADER_NAME are canonical single values', () => {
    expect(DEFAULT_SERVER_PORT).toBe(3000);
    expect(CSRF_HEADER_NAME).toBe('x-ambrosio-csrf');
    expect(Value.Check(ErrorCodeSchema, 'validation_failed')).toBe(true);
  });
});
