// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';

import {
  BUILTIN_TICKET_PROVIDERS,
  CanonicalTicketQuerySchema,
  TICKET_OPERATION_STATUSES,
  TICKET_STATUS_CATEGORIES,
  TicketDraftSchema,
  TicketIssueSchema,
  TicketOperationSchema,
  TicketPatchSchema,
  TicketPreviewCitationSchema,
  TicketProviderDescriptorSchema,
  TicketProviderIdSchema,
} from './ticket-provider-schemas';

const issue = {
  provider: 'local_md',
  externalId: '1',
  externalKey: 'DEMO-1',
  url: null,
  kind: 'Task',
  title: 'Do it',
  statusCategory: 'in_progress',
  providerStatus: 'Doing',
  parentKey: null,
  labels: ['a'],
  assignee: null,
  iteration: { id: '3', name: 'Iteration 3', state: 'active' },
  renderedBodyMd: 'Body',
  updatedAt: '2026-01-01T00:00:00Z',
  providerMeta: { anything: [1, 2] },
};

describe('ticket provider schemas', () => {
  it('accepts a complete canonical issue', () => {
    expect(Value.Check(TicketIssueSchema, issue)).toBe(true);
  });

  it('rejects unknown properties on an issue', () => {
    expect(Value.Check(TicketIssueSchema, { ...issue, extra: true })).toBe(false);
  });

  it('accepts opaque lower-case provider ids and rejects other shapes', () => {
    for (const id of ['none', 'local_md', 'acme-tracker', 'ab']) {
      expect(Value.Check(TicketProviderIdSchema, id)).toBe(true);
    }
    for (const id of ['', 'a', 'Upper', '1abc', 'has space', 'x'.repeat(33)]) {
      expect(Value.Check(TicketProviderIdSchema, id)).toBe(false);
    }
    expect(BUILTIN_TICKET_PROVIDERS).toEqual(['none', 'local_md']);
  });

  it('describes a provider with its capabilities', () => {
    expect(
      Value.Check(TicketProviderDescriptorSchema, {
        id: 'local_md',
        label: 'Local Markdown',
        capabilities: { boards: false, iterations: false, publish: true, search: true },
      }),
    ).toBe(true);
  });

  it('knows exactly five status categories', () => {
    expect([...TICKET_STATUS_CATEGORIES]).toEqual([
      'todo',
      'in_progress',
      'review',
      'done',
      'canceled',
    ]);
    expect(Value.Check(TicketIssueSchema, { ...issue, statusCategory: 'blocked' })).toBe(false);
  });

  it('knows an unknown operation status for sent requests without an observed outcome', () => {
    expect(TICKET_OPERATION_STATUSES).toContain('unknown');
    const operation = {
      id: '018f1234-5678-7890-abcd-ef1234567890',
      projectId: '018f1234-5678-7890-abcd-ef1234567891',
      provider: 'local_md',
      planId: null,
      draftId: null,
      opKind: 'create',
      step: 'create',
      targetKey: null,
      idempotencyKey: 'key',
      payloadHash: `sha256:${'a'.repeat(64)}`,
      status: 'unknown',
      attempts: 1,
      approvalId: null,
      executedAt: null,
    };
    expect(Value.Check(TicketOperationSchema, operation)).toBe(true);
    expect(Value.Check(TicketOperationSchema, { ...operation, attempts: -1 })).toBe(false);
  });

  it('rejects a query without any filter property', () => {
    expect(Value.Check(CanonicalTicketQuerySchema, {})).toBe(false);
    expect(Value.Check(CanonicalTicketQuerySchema, { container: 'DEMO' })).toBe(true);
    expect(Value.Check(CanonicalTicketQuerySchema, { text: 'x'.repeat(201) })).toBe(false);
    expect(Value.Check(CanonicalTicketQuerySchema, { container: 'DEMO', limit: 101 })).toBe(false);
  });

  it('limits a query to 100 keys', () => {
    const keys = Array.from({ length: 101 }, (_, index) => `K-${index}`);
    expect(Value.Check(CanonicalTicketQuerySchema, { keys })).toBe(false);
    expect(Value.Check(CanonicalTicketQuerySchema, { keys: keys.slice(0, 100) })).toBe(true);
  });

  it('rejects a patch without any field and accepts placement changes', () => {
    expect(Value.Check(TicketPatchSchema, {})).toBe(false);
    expect(
      Value.Check(TicketPatchSchema, { placement: { kind: 'iteration', iterationId: '3' } }),
    ).toBe(true);
    expect(Value.Check(TicketPatchSchema, { placement: { kind: 'backlog' } })).toBe(true);
    expect(Value.Check(TicketPatchSchema, { placement: { kind: 'sideways' } })).toBe(false);
  });

  it('bounds a draft title to 1 through 255 characters', () => {
    const draft = {
      provider: 'local_md',
      container: 'DEMO',
      kind: 'Task',
      title: 'Ok',
      bodyMd: '',
      labels: [],
      fields: {},
    };
    expect(Value.Check(TicketDraftSchema, draft)).toBe(true);
    expect(Value.Check(TicketDraftSchema, { ...draft, title: '' })).toBe(false);
    expect(Value.Check(TicketDraftSchema, { ...draft, title: 'x'.repeat(256) })).toBe(false);
  });

  it('types preview citations as knowledge, code or source', () => {
    for (const kind of ['ku', 'code', 'source']) {
      expect(Value.Check(TicketPreviewCitationSchema, { kind, ref: 'r', label: 'l' })).toBe(true);
    }
    expect(Value.Check(TicketPreviewCitationSchema, { kind: 'other', ref: 'r', label: 'l' })).toBe(
      false,
    );
  });
});
