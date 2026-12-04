// SPDX-License-Identifier: Apache-2.0
import type { NewTicketOperation } from '@ambrosio/app-tickets';
import { beforeAll, describe, expect, it } from 'vitest';

import {
  FIXTURE_PROJECT_ID,
  databaseTestsConfigured,
  ensureFixtureRows,
  rolledBackAs,
} from './repository-db-test.js';
import { PgTicketOperationRepository } from './ticket-operations.js';

const PLAN = '00000000-0000-4000-8000-0000000c0001';
const DRAFT = '00000000-0000-4000-8000-0000000c0002';
const APPROVAL = '00000000-0000-4000-8000-0000000c0003';
const HASH = `sha256:${'c'.repeat(64)}`;

function uuid(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

function operation(n: number, overrides: Partial<NewTicketOperation> = {}): NewTicketOperation {
  return {
    id: uuid(n),
    projectId: FIXTURE_PROJECT_ID,
    provider: 'local_md',
    planId: PLAN,
    draftId: DRAFT,
    opKind: 'create',
    step: 'create',
    targetKey: null,
    idempotencyKey: `idem-${n}`,
    payloadHash: HASH,
    ...overrides,
  };
}

describe.skipIf(!databaseTestsConfigured())('PgTicketOperationRepository', () => {
  const operations = new PgTicketOperationRepository();

  beforeAll(ensureFixtureRows);

  it('stores a pending operation without an approval or attempts', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      const inserted = await operations.insertPending(tx, operation(1));
      const read = await operations.get(tx, uuid(1));
      return { inserted, read };
    });
    expect(outcome.inserted.ok && outcome.inserted.value.status).toBe('pending');
    expect(outcome.inserted.ok && outcome.inserted.value.attempts).toBe(0);
    expect(outcome.read.ok && outcome.read.value?.approvalId).toBeNull();
    expect(outcome.read.ok && outcome.read.value?.payloadHash).toBe(HASH);
  });

  it('refuses a second operation with the same idempotency key', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      await operations.insertPending(tx, operation(2, { idempotencyKey: 'same-key' }));
      const second = await operations.insertPending(
        tx,
        operation(3, { idempotencyKey: 'same-key' }),
      );
      const found = await operations.findByIdempotencyKey(tx, 'same-key');
      const missing = await operations.findByIdempotencyKey(tx, 'other-key');
      return { second, found, missing };
    });
    expect(!outcome.second.ok && outcome.second.error.code).toBe('conflict');
    expect(outcome.found.ok && outcome.found.value?.id).toBe(uuid(2));
    expect(outcome.missing).toEqual({ ok: true, value: null });
  });

  it('refuses to start an operation without an approval', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      await operations.insertPending(tx, operation(4));
      const started = await operations.markInFlight(tx, uuid(4), '');
      const read = await operations.get(tx, uuid(4));
      return { started, read };
    });
    expect(!outcome.started.ok && outcome.started.error.code).toBe('approval_required');
    expect(outcome.read.ok && outcome.read.value?.status).toBe('pending');
  });

  it('starts an operation once, binds the approval and counts the attempt', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      await operations.insertPending(tx, operation(5));
      const first = await operations.markInFlight(tx, uuid(5), APPROVAL);
      const second = await operations.markInFlight(tx, uuid(5), APPROVAL);
      const missing = await operations.markInFlight(tx, uuid(404), APPROVAL);
      const read = await operations.get(tx, uuid(5));
      return { first, second, missing, read };
    });
    expect(outcome.first.ok).toBe(true);
    expect(!outcome.second.ok && outcome.second.error.code).toBe('conflict');
    expect(!outcome.missing.ok && outcome.missing.error.code).toBe('not_found');
    expect(outcome.read.ok && outcome.read.value?.status).toBe('in_flight');
    expect(outcome.read.ok && outcome.read.value?.attempts).toBe(1);
    expect(outcome.read.ok && outcome.read.value?.approvalId).toBe(APPROVAL);
  });

  it('records a success with the provider key and the response', async () => {
    const executedAt = '2030-01-01T00:00:00.000Z';
    const outcome = await rolledBackAs('app', async (tx) => {
      await operations.insertPending(tx, operation(6));
      await operations.markInFlight(tx, uuid(6), APPROVAL);
      const done = await operations.markOutcome(tx, uuid(6), {
        status: 'succeeded',
        response: { key: 'PROJ-7' },
        targetKey: 'PROJ-7',
        executedAt,
      });
      const again = await operations.markOutcome(tx, uuid(6), {
        status: 'failed',
        response: null,
        targetKey: null,
        executedAt,
      });
      const read = await operations.get(tx, uuid(6));
      return { done, again, read };
    });
    expect(outcome.done.ok).toBe(true);
    expect(!outcome.again.ok && outcome.again.error.code).toBe('conflict');
    expect(outcome.read.ok && outcome.read.value?.status).toBe('succeeded');
    expect(outcome.read.ok && outcome.read.value?.targetKey).toBe('PROJ-7');
    expect(outcome.read.ok && outcome.read.value?.executedAt).toBe(executedAt);
  });

  it('refuses a create success that has no ticket key', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      await operations.insertPending(tx, operation(7));
      await operations.markInFlight(tx, uuid(7), APPROVAL);
      return operations.markOutcome(tx, uuid(7), {
        status: 'succeeded',
        response: {},
        targetKey: null,
        executedAt: null,
      });
    });
    expect(!outcome.ok && outcome.error.code).toBe('validation_failed');
  });

  it('refuses an outcome for an operation that never started', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      await operations.insertPending(tx, operation(8));
      const pending = await operations.markOutcome(tx, uuid(8), {
        status: 'failed',
        response: null,
        targetKey: null,
        executedAt: null,
      });
      const missing = await operations.markOutcome(tx, uuid(808), {
        status: 'failed',
        response: null,
        targetKey: null,
        executedAt: null,
      });
      return { pending, missing };
    });
    expect(!outcome.pending.ok && outcome.pending.error.code).toBe('conflict');
    expect(!outcome.missing.ok && outcome.missing.error.code).toBe('not_found');
  });

  it('retries a failed operation and counts the second attempt', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      await operations.insertPending(tx, operation(9));
      await operations.markInFlight(tx, uuid(9), APPROVAL);
      await operations.markOutcome(tx, uuid(9), {
        status: 'failed',
        response: null,
        targetKey: null,
        executedAt: null,
      });
      const retry = await operations.markInFlight(tx, uuid(9), APPROVAL);
      return { retry, read: await operations.get(tx, uuid(9)) };
    });
    expect(outcome.retry.ok).toBe(true);
    expect(outcome.read.ok && outcome.read.value?.attempts).toBe(2);
  });

  it('never restarts an operation whose outcome is unknown', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      await operations.insertPending(tx, operation(10));
      await operations.markInFlight(tx, uuid(10), APPROVAL);
      await operations.markOutcome(tx, uuid(10), {
        status: 'unknown',
        response: null,
        targetKey: null,
        executedAt: null,
      });
      return operations.markInFlight(tx, uuid(10), APPROVAL);
    });
    expect(!outcome.ok && outcome.error.code).toBe('conflict');
  });

  it('lists a plan in creation order and the recoverable operations of a project', async () => {
    const outcome = await rolledBackAs('app', async (tx) => {
      const other = '00000000-0000-4000-8000-0000000c0099';
      for (const n of [21, 22, 23]) {
        await operations.insertPending(tx, operation(n));
      }
      await operations.insertPending(tx, operation(24, { planId: other }));
      await operations.markInFlight(tx, uuid(22), APPROVAL);
      await operations.markInFlight(tx, uuid(23), APPROVAL);
      await operations.markOutcome(tx, uuid(23), {
        status: 'unknown',
        response: null,
        targetKey: null,
        executedAt: null,
      });
      const plan = await operations.listByPlan(tx, PLAN);
      const recoverable = await operations.listRecoverable(tx, FIXTURE_PROJECT_ID);
      const elsewhere = await operations.listRecoverable(tx, uuid(9999));
      return { plan, recoverable, elsewhere };
    });
    expect(outcome.plan.ok && outcome.plan.value.map((o) => o.id)).toEqual([
      uuid(21),
      uuid(22),
      uuid(23),
    ]);
    expect(outcome.recoverable.ok && outcome.recoverable.value.map((o) => o.id)).toEqual([
      uuid(22),
      uuid(23),
    ]);
    expect(outcome.elsewhere).toEqual({ ok: true, value: [] });
  });
});
