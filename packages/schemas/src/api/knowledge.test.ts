// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';

import { PageQuerySchema } from '../common';
import {
  CreateSourceRequest,
  DecideProposalRequest,
  KNOWLEDGE_ROUTES,
  ListUnitsQuery,
  UpdateBookOutlineRequest,
} from './knowledge';

describe('knowledge API schemas', () => {
  it('registers nineteen knowledge module routes including outline and promote', () => {
    expect(KNOWLEDGE_ROUTES).toHaveLength(19);
    const paths = KNOWLEDGE_ROUTES.map((route) => route.path);
    expect(paths).toContain('/book/books/{key}/outline');
    expect(paths).toContain('/explainers/{id}/promote');
    expect(paths).toContain('/ingest/{id}/proposals');
  });

  it('CreateSourceRequest rejects restricted classifications at the boundary', () => {
    expect(
      Value.Check(CreateSourceRequest, {
        uri: 'https://example.com/x',
        title: 'x',
        classification: 'public',
      }),
    ).toBe(true);
    expect(
      Value.Check(CreateSourceRequest, {
        uri: 'https://example.com/x',
        title: 'x',
        classification: 'restricted',
      }),
    ).toBe(false);
  });

  it('ListUnitsQuery extends page query and rejects limit above 200', () => {
    expect(Value.Check(ListUnitsQuery, { q: 'brain', limit: 50 })).toBe(true);
    expect(Value.Check(ListUnitsQuery, { limit: 201 })).toBe(false);
    expect(Value.Check(ListUnitsQuery, { limit: 50, unknown: true })).toBe(false);
    expect(Value.Check(PageQuerySchema, {})).toBe(true);
  });

  it('DecideProposalRequest rejects edit decisions without a statement', () => {
    expect(
      Value.Check(DecideProposalRequest, {
        decision: 'edit',
        body: 'updated body',
      }),
    ).toBe(false);
  });

  it('UpdateBookOutlineRequest carries only the human-authored outline text', () => {
    expect(Value.Check(UpdateBookOutlineRequest, { outline: '# Chapter 1' })).toBe(true);
    expect(
      Value.Check(UpdateBookOutlineRequest, {
        outline: 'text',
        actor: 'person',
      }),
    ).toBe(false);
  });
});
