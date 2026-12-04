// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { InvariantError } from './assert';
import type { Clock } from './clock';
import { EVENT_TYPES, createEvent, isEventType, type EventType } from './events';

const DOMAIN_EVENT_TYPES = [
  'source.ingested',
  'proposal.created',
  'proposal.decided',
  'ku.revised',
  'ticket.validated',
  'ticket.published',
  'ticket.placed',
  'run.started',
  'run.step.completed',
  'gate.requested',
  'gate.decided',
  'pr.detected',
  'review.completed',
  'finding.verdict',
  'retrospective.completed',
  'blueprint.published',
  'maintenance.report',
] as const satisfies readonly EventType[];

const PRIOR_EVENT_TYPES = [
  'source.ingested',
  'proposal.created',
  'proposal.decided',
  'ku.revised',
  'ticket.validated',
  'ticket.published',
  'ticket.placed',
  'ticket.drifted',
  'work.created',
  'work.imported',
  'work.state_changed',
  'intake.started',
  'intake.source_read',
  'intake.question_asked',
  'intake.answered',
  'intake.confirmed',
  'dossier.stale',
  'plan.proposed',
  'plan.approved',
  'plan.stale',
  'agent_request.recorded',
  'run.started',
  'run.step.started',
  'run.step.completed',
  'run.completed',
  'run.cancelled',
  'gate.requested',
  'gate.decided',
  'note.added',
  'pr.detected',
  'pr.synced',
  'pr.dependency_changed',
  'review.completed',
  'finding.verdict',
  'external_review.drafted',
  'external_review.posted',
  'retrospective.completed',
  'blueprint.published',
  'agent.installed',
  'agent.trusted',
  'reference.proposed',
  'reference.decided',
  'maintenance.report',
  'dream.completed',
  'digest.created',
  'claim.checked',
  'sweep.completed',
  'outbox.sent',
  'approval.issued',
  'approval.consumed',
  'ecosystem.scanned',
  'export.created',
] as const satisfies readonly EventType[];

const NEW_EVENT_TYPES = [
  'proposal.discarded_invalid',
  'ku.contested',
  'changeset.staged',
  'changeset.published',
  'changeset.reverted',
  'source.event_recorded',
  'source.purged',
  'ecosystem.restored',
  'dream.stage_checkpointed',
  'signal.received',
  'brain.promoted',
  'project.created',
  'project.handoff_saved',
  'unit.classification_raised',
] as const satisfies readonly EventType[];

const EVENT_NAME_PATTERN = /^[a-z_]+(\.[a-z_]+)+$/;

describe('EVENT_TYPES catalogue', () => {
  it('has exactly the 66 catalogued types, unique and well-formed', () => {
    expect(EVENT_TYPES).toHaveLength(66);
    expect([...EVENT_TYPES]).toEqual([...PRIOR_EVENT_TYPES, ...NEW_EVENT_TYPES]);
    expect(new Set(EVENT_TYPES).size).toBe(66);
    for (const name of EVENT_TYPES) {
      expect(name).toMatch(EVENT_NAME_PATTERN);
    }
  });

  it('keeps the earlier 52 types in their original order ahead of the 14 appended types', () => {
    expect(PRIOR_EVENT_TYPES).toHaveLength(52);
    expect(NEW_EVENT_TYPES).toHaveLength(14);
    expect([...EVENT_TYPES].slice(0, 52)).toEqual([...PRIOR_EVENT_TYPES]);
    expect([...EVENT_TYPES].slice(52)).toEqual([...NEW_EVENT_TYPES]);
  });

  it('recognises every appended type through isEventType', () => {
    for (const name of NEW_EVENT_TYPES) {
      expect(isEventType(name)).toBe(true);
    }
  });

  it('includes every documented domain event type', () => {
    for (const name of DOMAIN_EVENT_TYPES) {
      expect(EVENT_TYPES).toContain(name);
    }
  });
});

describe('createEvent', () => {
  const fixedClock: Clock = {
    now: () => new Date('2026-01-15T12:34:56.789Z'),
  };

  it('stamps occurredAt from the injected clock and returns a frozen event', () => {
    const event = createEvent(
      {
        type: 'ticket.published',
        aggregate: 'ticket_draft',
        aggregateId: '550e8400-e29b-41d4-a716-446655440000',
        payload: { issueKey: 'PROJ-1' },
        actor: 'jane.doe',
      },
      fixedClock,
    );
    expect(event.occurredAt).toBe('2026-01-15T12:34:56.789Z');
    expect(Object.isFrozen(event)).toBe(true);
    expect(event.type).toBe('ticket.published');
    expect(event.aggregate).toBe('ticket_draft');
    expect(event.payload).toEqual({ issueKey: 'PROJ-1' });
  });
});

describe('createEvent validation and isEventType', () => {
  const clock: Clock = { now: () => new Date('2026-01-01T00:00:00.000Z') };

  it('throws InvariantError for an unknown type or empty actor; isEventType rejects unknown strings', () => {
    expect(isEventType('ticket.published')).toBe(true);
    expect(isEventType('ticket.deleted')).toBe(false);
    expect(isEventType(42)).toBe(false);

    const base = {
      aggregate: 'ticket_draft',
      aggregateId: 'id-1',
      payload: {},
      actor: 'jane.doe',
    };

    expect(() =>
      createEvent({ ...base, type: 'ticket.deleted' as EventType, actor: 'jane.doe' }, clock),
    ).toThrow(InvariantError);

    expect(() => createEvent({ ...base, type: 'ticket.published', actor: '' }, clock)).toThrow(
      InvariantError,
    );

    expect(() => createEvent({ ...base, type: 'ticket.published', aggregate: '' }, clock)).toThrow(
      InvariantError,
    );

    expect(() =>
      createEvent({ ...base, type: 'ticket.published', aggregateId: '' }, clock),
    ).toThrow(InvariantError);
  });
});
