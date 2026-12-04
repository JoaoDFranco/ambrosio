// SPDX-License-Identifier: Apache-2.0
import { hashPayload } from '@ambrosio/kernel';
import { describe, expect, it } from 'vitest';

import type { TicketDraftResponse, TicketPreviewResponse } from './tickets';
import {
  buildTicketIssueCreateApprovalPayload,
  buildTicketIssueUpdateApprovalPayload,
  ticketIssueCreateApprovalPayloadHash,
  ticketIssueUpdateApprovalPayloadHash,
} from './ticket-approvals';

const DRAFT_ID = '11111111-1111-4111-8111-111111111111';

const draft: TicketDraftResponse = {
  id: DRAFT_ID,
  status: 'draft',
  flavourKey: 'core/spike',
  flavourVersion: '1.0.0',
  site: 'example',
  project: 'DEMO',
  parentDraftId: null,
  childDraftIds: [],
  spec: {
    schema: 'ambrosio.ticket/spike@1',
    draftId: DRAFT_ID,
    origin: 'studio',
    flavour: { key: 'core/spike', version: '1.0.0' },
    target: { provider: 'local_md', container: 'DEMO', kind: 'Spike' },
    title: 'Investigate cache',
    sections: {},
    references: [],
    classification: 'internal',
  },
  createdAt: '2026-01-01T10:00:00.000Z',
  updatedAt: '2026-01-01T12:00:00.000Z',
};

const preview: TicketPreviewResponse = {
  markdown: '# Title',
  providerBody: { type: 'doc' },
  fieldMap: { summary: { value: 'Title', required: true } },
  parent: null,
  payload: { fields: { summary: 'Title' } },
  payloadHash: 'sha256:' + 'a'.repeat(64),
  boardResolution: { kind: 'use', boardId: '12', boardName: 'Demo', boardType: 'scrum' },
  boardFilter: { mismatch: null },
  allowBacklog: false,
  placementPlan: [],
  iterationOptions: [],
  citations: [],
};

describe('ticket approval payloads', () => {
  const baseCreate = {
    draft,
    preview,
    provider: 'tracker',
    container: 'DEMO',
    iterationId: '12',
    placement: { kind: 'sprint', boardId: '12', sprintId: '55' },
    childDraftIds: [],
    saveIterationAsDefault: false,
  } as const;

  it('create payload hash matches the canonical payload object and carries the neutral binding', () => {
    const payload = buildTicketIssueCreateApprovalPayload(baseCreate);
    expect(ticketIssueCreateApprovalPayloadHash(payload)).toBe(hashPayload(payload));
    expect(payload.binding).toEqual({ provider: 'tracker', container: 'DEMO', iterationId: '12' });
    expect(payload.createPayload).toEqual({ fields: { summary: 'Title' } });
    expect(payload.saveIterationAsDefault).toBe(false);
    expect('childDraftIds' in payload).toBe(false);
    expect('children' in payload).toBe(false);
  });

  it('create payload hash changes when the iteration, container or provider change', () => {
    const base = ticketIssueCreateApprovalPayloadHash(
      buildTicketIssueCreateApprovalPayload(baseCreate),
    );
    const otherIteration = buildTicketIssueCreateApprovalPayload({
      ...baseCreate,
      iterationId: '99',
      placement: { kind: 'sprint', boardId: '99', sprintId: '55' },
    });
    const otherContainer = buildTicketIssueCreateApprovalPayload({
      ...baseCreate,
      container: 'OTHER',
    });
    const otherProvider = buildTicketIssueCreateApprovalPayload({
      ...baseCreate,
      provider: 'elsewhere',
    });
    expect(ticketIssueCreateApprovalPayloadHash(otherIteration)).not.toBe(base);
    expect(ticketIssueCreateApprovalPayloadHash(otherContainer)).not.toBe(base);
    expect(ticketIssueCreateApprovalPayloadHash(otherProvider)).not.toBe(base);
  });

  it('create payload omits the iteration when none is given and lists child drafts when present', () => {
    const withoutIteration = buildTicketIssueCreateApprovalPayload({
      draft,
      preview,
      provider: 'tracker',
      container: 'DEMO',
      placement: { kind: 'backlog', boardId: '12' },
      childDraftIds: ['22222222-2222-4222-8222-222222222222'],
      saveIterationAsDefault: true,
      children: {
        '22222222-2222-4222-8222-222222222222': {
          spec: draft.spec,
          fieldMap: preview.fieldMap,
          createPayload: { fields: { summary: 'Child' } },
          title: 'Child',
        },
      },
    });
    expect(withoutIteration.binding).toEqual({ provider: 'tracker', container: 'DEMO' });
    expect(withoutIteration.childDraftIds).toEqual(['22222222-2222-4222-8222-222222222222']);
    expect(Object.keys(withoutIteration.children ?? {})).toEqual([
      '22222222-2222-4222-8222-222222222222',
    ]);
  });

  it('update payload hash changes when the body, provider or external key change', () => {
    const base = buildTicketIssueUpdateApprovalPayload({
      bodyMarkdown: '# Title',
      externalKey: 'DEMO-1',
      provider: 'tracker',
    });
    expect(ticketIssueUpdateApprovalPayloadHash(base)).toBe(hashPayload(base));
    const otherProvider = buildTicketIssueUpdateApprovalPayload({
      bodyMarkdown: '# Title',
      externalKey: 'DEMO-1',
      provider: 'elsewhere',
    });
    const otherKey = buildTicketIssueUpdateApprovalPayload({
      bodyMarkdown: '# Title',
      externalKey: 'DEMO-2',
      provider: 'tracker',
    });
    const otherBody = buildTicketIssueUpdateApprovalPayload({
      bodyMarkdown: '# Other',
      externalKey: 'DEMO-1',
      provider: 'tracker',
    });
    for (const other of [otherProvider, otherKey, otherBody]) {
      expect(ticketIssueUpdateApprovalPayloadHash(other)).not.toBe(
        ticketIssueUpdateApprovalPayloadHash(base),
      );
    }
  });
});
