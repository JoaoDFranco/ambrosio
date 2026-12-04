// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { Type } from '@sinclair/typebox';
import { isErr, isOk } from '@ambrosio/kernel';

import { StudioTicketSpec, TicketSpec } from './messages/ticket-spec';
import {
  MAX_VALIDATION_ISSUES,
  compileValidator,
  parseJson,
  parseYamlInput,
  validate,
} from './validate';
import { SCHEMA_ID_PATTERN, SCHEMA_REGISTRY, getSchema, listSchemaIds } from './registry';

const studioSpec = {
  schema: 'ambrosio.ticket/spike@1',
  draftId: '018f1234-5678-7890-abcd-ef1234567890',
  origin: 'studio',
  flavour: { key: 'spike', version: '1.0.0' },
  target: {
    provider: 'local_md',
    container: 'DEMO',
    kind: 'Spike',
    parentKey: 'DEMO-100',
  },
  title: '[Spike] Validate the Cursor TypeScript SDK for local Ambrosio runs',
  sections: {
    goal: 'Confirm local SDK streaming.',
  },
  references: [{ kind: 'ku', ref: 'feature-flag@r1' }],
  classification: 'internal',
};

describe('validate', () => {
  it('returns ok with the same value for a valid TicketSpec', () => {
    const result = validate(TicketSpec, studioSpec);
    expect(isOk(result)).toBe(true);
    if (isOk(result)) {
      expect(result.value).toBe(studioSpec);
    }
  });

  it('reports nested paths when a union section variant fails on a missing field', () => {
    const acceptanceCriterion = Type.Object(
      {
        id: Type.String({ minLength: 1 }),
        text: Type.String(),
        sources: Type.Array(Type.String(), { minItems: 1 }),
      },
      { additionalProperties: false },
    );
    const sectionText = Type.Object(
      {
        text: Type.String(),
        sources: Type.Array(Type.String(), { minItems: 1 }),
      },
      { additionalProperties: false },
    );
    const schema = Type.Object(
      {
        sections: Type.Record(
          Type.String(),
          Type.Union([sectionText, Type.Array(acceptanceCriterion)]),
        ),
      },
      { additionalProperties: false },
    );
    const result = validate(schema, {
      sections: {
        acceptance_criteria: [{ id: 'ac1', sources: ['answer:q1'] }],
      },
    });
    expect(isErr(result)).toBe(true);
    if (isErr(result)) {
      const issues = result.error.details?.['issues'] as { path: string }[] | undefined;
      expect(issues?.some((issue) => issue.path === '/sections/acceptance_criteria/0/text')).toBe(
        true,
      );
    }
  });

  it('reports only the missing title of a studio TicketSpec, not imported-variant issues', () => {
    const withoutTitle = { ...studioSpec };
    delete (withoutTitle as { title?: string }).title;
    const result = validate(TicketSpec, withoutTitle);
    expect(isErr(result)).toBe(true);
    if (isErr(result)) {
      const issues = result.error.details?.['issues'] as { path: string }[] | undefined;
      expect([...new Set(issues?.map((issue) => issue.path))]).toEqual(['/title']);
    }
  });

  it('returns validation_failed with path /title for a missing title', () => {
    const withoutTitle = { ...studioSpec };
    delete (withoutTitle as { title?: string }).title;
    const result = validate(StudioTicketSpec, withoutTitle);
    expect(isErr(result)).toBe(true);
    if (isErr(result)) {
      expect(result.error.code).toBe('validation_failed');
      const issues = result.error.details?.['issues'] as { path: string }[] | undefined;
      expect(issues?.some((issue) => issue.path === '/title')).toBe(true);
    }
  });

  it('parseJson returns validation_failed for malformed JSON without throwing', () => {
    const malformed = '{not json';
    expect(() => parseJson(TicketSpec, malformed)).not.toThrow();
    const result = parseJson(TicketSpec, malformed);
    expect(isErr(result)).toBe(true);
    if (isErr(result)) {
      expect(result.error.code).toBe('validation_failed');
      const issues = result.error.details?.['issues'] as
        { path: string; message: string }[] | undefined;
      expect(issues?.[0]?.path).toBe('');
      expect(issues?.[0]?.message).toBe('Invalid JSON syntax');
      expect(JSON.stringify(issues).includes(malformed)).toBe(false);
    }
  });

  it('does not mutate or default the input on validation', () => {
    const input = { count: 1 };
    const schema = Type.Object(
      { count: Type.Integer({ default: 99 }) },
      { additionalProperties: false },
    );
    const before = structuredClone(input);
    const result = validate(schema, input);
    expect(isOk(result)).toBe(true);
    expect(input).toEqual(before);
    if (isOk(result)) {
      expect(result.value).toEqual({ count: 1 });
    }
  });

  it('every SCHEMA_REGISTRY id matches SCHEMA_ID_PATTERN and equals its schema $id', () => {
    for (const id of listSchemaIds()) {
      expect(id).toMatch(SCHEMA_ID_PATTERN);
      expect(SCHEMA_REGISTRY[id]?.$id).toBe(id);
    }
  });

  it("getSchema('ambrosio.unknown@1') returns not_found", () => {
    const result = getSchema('ambrosio.unknown@1');
    expect(isErr(result)).toBe(true);
    if (isErr(result)) {
      expect(result.error.code).toBe('not_found');
    }
  });

  it('caps error issues at MAX_VALIDATION_ISSUES', () => {
    const fields = Object.fromEntries(
      Array.from({ length: MAX_VALIDATION_ISSUES + 5 }, (_value, index) => [
        `field${index}`,
        Type.String(),
      ]),
    );
    const schema = Type.Object(fields, { additionalProperties: false });
    const result = compileValidator(schema).validate({});
    expect(isErr(result)).toBe(true);
    if (isErr(result)) {
      const issues = result.error.details?.['issues'] as unknown[] | undefined;
      expect(issues?.length).toBe(MAX_VALIDATION_ISSUES);
    }
  });

  it('does not echo the input value in validation messages', () => {
    const secret = 'super-secret-token-value';
    const schema = Type.Object(
      { token: Type.String({ pattern: '^expected-token$' }) },
      { additionalProperties: false },
    );
    const result = validate(schema, { token: secret });
    expect(isErr(result)).toBe(true);
    if (isErr(result)) {
      const serialized = JSON.stringify(result.error.details?.['issues']);
      expect(serialized.includes(secret)).toBe(false);
    }
  });

  it('parseYamlInput attaches source on failure', () => {
    const schema = Type.Object({ name: Type.String() }, { additionalProperties: false });
    const result = parseYamlInput(schema, {}, 'packs/core/flavours/spike.yaml');
    expect(isErr(result)).toBe(true);
    if (isErr(result)) {
      expect(result.error.details?.['source']).toBe('packs/core/flavours/spike.yaml');
    }
  });
});
