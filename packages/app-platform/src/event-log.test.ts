// SPDX-License-Identifier: Apache-2.0
import type { AppDeps, UseCaseContext } from '@ambrosio/app-kit';
import {
  InMemoryUnitOfWork,
  StaticSettings,
  StaticToggles,
  newRecordingLogger,
} from '@ambrosio/app-kit/testing';
import { createEvent } from '@ambrosio/kernel';
import { describe, expect, it } from 'vitest';

import { AUDIT_EVENT_TYPES, EventLogService } from './event-log';
import { InMemoryEventLogRepository } from './testing/approvals-fakes';

const ctx: UseCaseContext = {
  actor: 'test.actor',
  workspaceId: '22222222-2222-4222-8222-222222222222',
  requestId: '33333333-3333-4333-8333-333333333333',
};

function buildDeps(): AppDeps {
  return {
    clock: { now: () => new Date('2026-01-01T12:00:00.000Z') },
    ids: {
      next: () => '99999999-9999-4999-8999-999999999999',
    },
    uow: new InMemoryUnitOfWork(),
    events: { append: async () => {} },
    settings: new StaticSettings(),
    toggles: new StaticToggles(),
    logger: newRecordingLogger(),
  };
}

function eventId(index: number): string {
  return `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
}

function seedEvent(
  repo: InMemoryEventLogRepository,
  id: string,
  type: Parameters<typeof createEvent>[0]['type'],
  seqOffset: number,
): void {
  const clock = {
    now: () => new Date(Date.parse('2026-01-01T12:00:00.000Z') + seqOffset),
  };
  repo.append(
    { __brand: 'Tx' },
    id,
    createEvent(
      {
        type,
        aggregate: 'test',
        aggregateId: 'agg-1',
        actor: 'test.actor',
        payload: { index: seqOffset },
      },
      clock,
    ),
  );
}

describe('EventLogService query', () => {
  it('pages results in sequence order with default limit fifty and maximum two hundred', async () => {
    const repo = new InMemoryEventLogRepository();
    for (let index = 0; index < 250; index += 1) {
      seedEvent(repo, eventId(index + 1), 'ticket.published', index);
    }
    const service = new EventLogService(buildDeps(), { events: repo });
    const firstPage = await service.query(ctx, {});
    expect(firstPage.ok).toBe(true);
    if (!firstPage.ok) {
      return;
    }
    expect(firstPage.value.items).toHaveLength(50);
    expect(firstPage.value.items[0]?.id).toBe(eventId(1));
    expect(firstPage.value.items[49]?.id).toBe(eventId(50));
    expect(firstPage.value.nextCursor).not.toBeNull();

    const secondPage = await service.query(ctx, { cursor: firstPage.value.nextCursor ?? '' });
    expect(secondPage.ok).toBe(true);
    if (!secondPage.ok) {
      return;
    }
    expect(secondPage.value.items[0]?.id).toBe(eventId(51));

    const capped = await service.query(ctx, { limit: 500 });
    expect(capped.ok).toBe(true);
    if (!capped.ok) {
      return;
    }
    expect(capped.value.items).toHaveLength(200);

    const invalidType = await service.query(ctx, {
      types: ['ticket.deleted' as 'ticket.published'],
    });
    expect(invalidType.ok).toBe(false);
    if (invalidType.ok) {
      return;
    }
    expect(invalidType.error.code).toBe('validation_failed');
  });
});

describe('EventLogService feed', () => {
  it('returns only events strictly after the last id and not_found for an unknown id', async () => {
    const repo = new InMemoryEventLogRepository();
    seedEvent(repo, '11111111-1111-4111-8111-111111111111', 'ticket.published', 1);
    seedEvent(repo, '22222222-2222-4222-8222-222222222222', 'ticket.placed', 2);
    seedEvent(repo, '33333333-3333-4333-8333-333333333333', 'outbox.sent', 3);
    const service = new EventLogService(buildDeps(), { events: repo });

    const fresh = await service.feed(null, 10);
    expect(fresh.ok).toBe(true);
    if (!fresh.ok) {
      return;
    }
    expect(fresh.value).toHaveLength(0);

    const afterFirst = await service.feed('11111111-1111-4111-8111-111111111111', 10);
    expect(afterFirst.ok).toBe(true);
    if (!afterFirst.ok) {
      return;
    }
    expect(afterFirst.value.map((event) => event.id)).toEqual([
      '22222222-2222-4222-8222-222222222222',
      '33333333-3333-4333-8333-333333333333',
    ]);

    const missing = await service.feed('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 10);
    expect(missing.ok).toBe(false);
    if (missing.ok) {
      return;
    }
    expect(missing.error.code).toBe('not_found');
  });
});

describe('EventLogService audit', () => {
  it('returns only audit event types newest first', async () => {
    const repo = new InMemoryEventLogRepository();
    seedEvent(repo, '11111111-1111-4111-8111-111111111111', 'ticket.published', 1);
    seedEvent(repo, '22222222-2222-4222-8222-222222222222', 'run.started', 2);
    seedEvent(repo, '33333333-3333-4333-8333-333333333333', 'approval.consumed', 3);
    seedEvent(repo, '44444444-4444-4444-8444-444444444444', 'gate.decided', 4);
    const service = new EventLogService(buildDeps(), { events: repo });
    const audit = await service.audit(ctx, {});
    expect(audit.ok).toBe(true);
    if (!audit.ok) {
      return;
    }
    expect(audit.value.items.map((event) => event.type)).toEqual([
      'gate.decided',
      'approval.consumed',
      'ticket.published',
    ]);
    for (const type of audit.value.items.map((event) => event.type)) {
      expect(AUDIT_EVENT_TYPES.includes(type as (typeof AUDIT_EVENT_TYPES)[number])).toBe(true);
    }
    expect(audit.value.nextCursor).toBeNull();
  });

  it('lists publishes, reverts, purges, restores, promotions and classification raises', async () => {
    const repo = new InMemoryEventLogRepository();
    const audited = [
      'changeset.published',
      'changeset.reverted',
      'source.purged',
      'ecosystem.restored',
      'brain.promoted',
      'unit.classification_raised',
    ] as const;
    audited.forEach((type, index) => {
      seedEvent(repo, eventId(index + 1), type, index);
    });
    seedEvent(repo, eventId(50), 'changeset.staged', 50);
    seedEvent(repo, eventId(51), 'ku.contested', 51);
    const service = new EventLogService(buildDeps(), { events: repo });
    const audit = await service.audit(ctx, {});
    expect(audit.ok).toBe(true);
    if (!audit.ok) {
      return;
    }
    expect(audit.value.items.map((event) => event.type).sort()).toEqual([...audited].sort());
    for (const type of audited) {
      expect(AUDIT_EVENT_TYPES).toContain(type);
    }
  });

  it('pages newest first so the latest audit events are reachable beyond the page limit', async () => {
    const repo = new InMemoryEventLogRepository();
    for (let index = 0; index < 260; index += 1) {
      seedEvent(
        repo,
        eventId(index + 1),
        index % 2 === 0 ? 'approval.issued' : 'run.started',
        index,
      );
    }
    const service = new EventLogService(buildDeps(), { events: repo });

    const firstPage = await service.audit(ctx, {});
    expect(firstPage.ok).toBe(true);
    if (!firstPage.ok) {
      return;
    }
    expect(firstPage.value.items).toHaveLength(50);
    expect(firstPage.value.items[0]?.id).toBe(eventId(259));
    expect(firstPage.value.items[1]?.id).toBe(eventId(257));

    const secondPage = await service.audit(ctx, {
      cursor: firstPage.value.nextCursor ?? '',
      limit: 500,
    });
    expect(secondPage.ok).toBe(true);
    if (!secondPage.ok) {
      return;
    }
    expect(secondPage.value.items).toHaveLength(80);
    expect(secondPage.value.items[0]?.id).toBe(eventId(159));
    expect(secondPage.value.items.at(-1)?.id).toBe(eventId(1));
    expect(secondPage.value.nextCursor).toBeNull();
  });

  it('narrows by a caller type filter and rejects types outside the audit view', async () => {
    const repo = new InMemoryEventLogRepository();
    seedEvent(repo, eventId(1), 'approval.issued', 1);
    seedEvent(repo, eventId(2), 'gate.decided', 2);
    seedEvent(repo, eventId(3), 'approval.issued', 3);
    const service = new EventLogService(buildDeps(), { events: repo });

    const narrowed = await service.audit(ctx, { types: ['approval.issued'] });
    expect(narrowed.ok).toBe(true);
    if (!narrowed.ok) {
      return;
    }
    expect(narrowed.value.items.map((event) => event.id)).toEqual([eventId(3), eventId(1)]);

    const rejected = await service.audit(ctx, { types: ['run.started'] });
    expect(rejected.ok).toBe(false);
    if (rejected.ok) {
      return;
    }
    expect(rejected.error.code).toBe('validation_failed');
  });

  it('records serialise to JSON without a sequence field', async () => {
    const repo = new InMemoryEventLogRepository();
    seedEvent(repo, eventId(1), 'approval.issued', 1);
    const service = new EventLogService(buildDeps(), { events: repo });
    const audit = await service.audit(ctx, {});
    expect(audit.ok).toBe(true);
    if (!audit.ok) {
      return;
    }
    const [record] = audit.value.items;
    expect(record).toBeDefined();
    expect(record).not.toHaveProperty('seq');
    expect(() => JSON.stringify(record)).not.toThrow();
  });
});
