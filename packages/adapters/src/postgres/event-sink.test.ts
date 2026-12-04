// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import type { Insertable } from 'kysely';

import { createEvent, InvariantError, type Clock, type DomainEvent } from '@ambrosio/kernel';

import { UuidV7Generator } from '../system/ids.js';
import { createDatabase } from './db.js';
import { compileEventInsert, PgEventSink, toEventRow } from './event-sink.js';
import type { EventTable } from './db-types.js';
import { PgUnitOfWork } from './unit-of-work.js';

class FixedClock implements Clock {
  private readonly instant: Date;

  constructor(instant: Date) {
    this.instant = instant;
  }

  now(): Date {
    return this.instant;
  }
}

const clock = new FixedClock(new Date('2026-01-15T12:00:00.000Z'));
const ids = new UuidV7Generator(clock);

function sampleEvent(type: DomainEvent['type'] = 'run.started'): DomainEvent {
  return createEvent(
    {
      type,
      aggregate: 'run',
      aggregateId: '00000000-0000-4000-8000-000000000099',
      payload: { runId: '00000000-0000-4000-8000-000000000099' },
      actor: 'tester',
    },
    clock,
  );
}

const configuredTestUrl = process.env.AMBROSIO_TEST_DATABASE_URL;
const dbDescribe = configuredTestUrl ? describe : describe.skip;

dbDescribe('[db] PgEventSink validation', () => {
  it('rejects an unknown event type or a non-finite payload number and inserts nothing from the batch', async () => {
    const handle = createDatabase({ connectionString: configuredTestUrl as string });
    const uow = new PgUnitOfWork(handle.db);
    const sink = new PgEventSink(ids);
    try {
      await expect(
        uow.run(async (tx) => {
          await sink.append(tx, [
            sampleEvent(),
            {
              ...sampleEvent(),
              type: 'not.a.real.event' as DomainEvent['type'],
            },
          ]);
        }),
      ).rejects.toBeInstanceOf(InvariantError);

      await expect(
        uow.run(async (tx) => {
          await sink.append(tx, [
            sampleEvent(),
            { ...sampleEvent(), payload: { value: Number.NaN } },
          ]);
        }),
      ).rejects.toBeInstanceOf(InvariantError);

      const count = await handle.db
        .selectFrom('public.event')
        .select((eb) => eb.fn.countAll<number>().as('count'))
        .where('aggregate_id', '=', '00000000-0000-4000-8000-000000000099')
        .executeTakeFirstOrThrow();
      expect(Number(count.count)).toBe(0);
    } finally {
      await handle.close();
    }
  });
});

describe('PgEventSink compile insert', () => {
  it('compiled insert maps DomainEvent fields to event columns in input order with workspace_id null', async () => {
    const handle = createDatabase({ connectionString: 'postgres://u:p@127.0.0.1:5432/x' });
    const first = sampleEvent('run.started');
    const second = sampleEvent('run.completed');
    const rows: Insertable<EventTable>[] = [
      toEventRow('11111111-1111-4111-8111-111111111111', first),
      toEventRow('22222222-2222-4222-8222-222222222222', second),
    ];
    const compiled = compileEventInsert(handle.db, rows);
    expect(compiled.sql.toLowerCase()).toContain('insert into');
    const startedIndex = compiled.parameters.indexOf('run.started');
    const completedIndex = compiled.parameters.indexOf('run.completed');
    expect(startedIndex).toBeGreaterThanOrEqual(0);
    expect(completedIndex).toBeGreaterThanOrEqual(0);
    expect(startedIndex).toBeLessThan(completedIndex);
    expect(rows.every((row) => row.workspace_id === null)).toBe(true);
    await handle.close();
  });
});

dbDescribe('[db] PgEventSink transactional outbox', () => {
  it('does not persist events when the unit of work rolls back', async () => {
    const handle = createDatabase({ connectionString: configuredTestUrl as string });
    const uow = new PgUnitOfWork(handle.db);
    const sink = new PgEventSink(ids);
    const aggregateId = `00000000-0000-4000-8000-${Date.now().toString().slice(-12)}`;
    try {
      await expect(
        uow.run(async (tx) => {
          await sink.append(tx, [
            createEvent(
              {
                type: 'run.started',
                aggregate: 'run',
                aggregateId,
                payload: { runId: aggregateId },
                actor: 'tester',
              },
              clock,
            ),
          ]);
          throw new Error('rollback events');
        }),
      ).rejects.toThrow('rollback events');

      const rows = await handle.db
        .selectFrom('public.event')
        .select('id')
        .where('aggregate_id', '=', aggregateId)
        .execute();
      expect(rows).toHaveLength(0);
    } finally {
      await handle.close();
    }
  });

  it('persists workspace_id as null because DomainEvent has no workspace field', async () => {
    const handle = createDatabase({ connectionString: configuredTestUrl as string });
    const uow = new PgUnitOfWork(handle.db);
    const sink = new PgEventSink(ids);
    const aggregateId = `00000000-0000-4000-8000-${Date.now().toString().slice(-12)}`;
    try {
      await uow.run(async (tx) => {
        await sink.append(tx, [
          createEvent(
            {
              type: 'maintenance.report',
              aggregate: 'maintenance',
              aggregateId,
              payload: { ok: true },
              actor: 'tester',
            },
            clock,
          ),
        ]);
      });
      const row = await handle.db
        .selectFrom('public.event')
        .select(['workspace_id'])
        .where('aggregate_id', '=', aggregateId)
        .executeTakeFirstOrThrow();
      expect(row.workspace_id).toBeNull();
    } finally {
      await handle.close();
    }
  });
});
