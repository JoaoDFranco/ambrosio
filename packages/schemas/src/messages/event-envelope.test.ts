// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { EVENT_TYPES } from '@ambrosio/kernel';
import { Value } from '@sinclair/typebox/value';

import { EventEnvelope, EventTypeSchema } from './event-envelope';

describe('event-envelope', () => {
  it('accepts every kernel EVENT_TYPES value and rejects unknown types', () => {
    for (const type of EVENT_TYPES) {
      expect(Value.Check(EventTypeSchema, type)).toBe(true);
      expect(
        Value.Check(EventEnvelope, {
          id: '018f1234-5678-7890-abcd-ef1234567890',
          type,
          aggregate: 'ticket_draft',
          aggregateId: '018f1234-5678-7890-abcd-ef1234567891',
          occurredAt: '2026-03-28T12:00:00Z',
          actor: 'jane.doe',
          payload: { sample: true },
        }),
      ).toBe(true);
    }
    expect(Value.Check(EventTypeSchema, 'ticket.deleted')).toBe(false);
  });

  it('accepts a ticket.published envelope', () => {
    expect(
      Value.Check(EventEnvelope, {
        id: '018f1234-5678-7890-abcd-ef1234567890',
        type: 'ticket.published',
        aggregate: 'ticket_draft',
        aggregateId: '018f1234-5678-7890-abcd-ef1234567891',
        occurredAt: '2026-03-28T12:00:00+00:00',
        actor: 'jane.doe',
        payload: { issueKey: 'DEMO-5818', approvalId: '018f1234-5678-7890-abcd-ef1234567892' },
      }),
    ).toBe(true);
  });
});
