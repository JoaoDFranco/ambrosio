// SPDX-License-Identifier: Apache-2.0
import type { Tx } from '@ambrosio/app-kit';
import type { StoredOutboxMessage } from '@ambrosio/app-platform';
import type { AppError } from '@ambrosio/kernel';
import { describe, expect, it } from 'vitest';

import type { ApprovalTable, SlackOutboxTable } from '../db-types.js';
import { createDatabase } from '../db.js';
import { PgUnitOfWork, txOf } from '../unit-of-work.js';
import { OUTBOX_CHECKS, PgOutboxRepository } from './platform-outbox.js';
import { RepositoryFailure, errOf, jsonbOf } from './repository-support.js';

const databaseUrl = process.env['AMBROSIO_TEST_DATABASE_URL'];

function uuid(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

function message(n: number, overrides: Partial<StoredOutboxMessage> = {}): StoredOutboxMessage {
  return {
    id: uuid(n),
    destination: { type: 'channel', to: 'C1' },
    text: 'hello',
    blocks: null,
    source: { kind: 'test', id: String(n) },
    scan: { secrets: 0, pii: 0, customerIds: 0 },
    payloadHash: `sha256:${'b'.repeat(64)}`,
    status: 'draft',
    idempotencyKey: `outbox-test-${n}`,
    approvalReceipt: null,
    auditReason: null,
    ts: null,
    ...overrides,
  };
}

class Rollback extends Error {
  readonly outcome: unknown;

  constructor(outcome: unknown) {
    super('rollback');
    this.outcome = outcome;
  }
}

describe('PgOutboxRepository without a database', () => {
  it('requires an approval token for a status that implies a send', async () => {
    const repository = new PgOutboxRepository();
    const failure = await repository
      .insert(
        { __brand: 'Tx' },
        message(1, { status: 'sent', postedAt: '2030-01-01T00:00:00.000Z' }),
      )
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(RepositoryFailure);
    expect((failure as RepositoryFailure).failure.code).toBe('approval_required');
  });
});

describe.skipIf(!databaseUrl)('PgOutboxRepository', () => {
  async function rolledBack<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    const handle = createDatabase({ connectionString: databaseUrl as string });
    try {
      await new PgUnitOfWork(handle.db).run(async (tx) => {
        throw new Rollback(await fn(tx));
      });
    } catch (error) {
      if (error instanceof Rollback) {
        return error.outcome as T;
      }
      throw error;
    } finally {
      await handle.close();
    }
    throw new Error('transaction did not roll back');
  }

  it('keeps the first row when the idempotency key repeats', async () => {
    const repository = new PgOutboxRepository();
    const outcome = await rolledBack(async (tx) => {
      await repository.insert(tx, message(2, { text: 'first' }));
      await repository.insert(tx, message(3, { text: 'second', idempotencyKey: 'outbox-test-2' }));
      return {
        byKey: await repository.findByIdempotencyKey(tx, 'outbox-test-2'),
        second: await repository.findById(tx, uuid(3)),
      };
    });
    expect(outcome.byKey?.text).toBe('first');
    expect(outcome.second).toBeNull();
  });

  it('rejects a compare-and-set update from a stale status', async () => {
    const repository = new PgOutboxRepository();
    const outcome = await rolledBack(async (tx) => {
      await repository.insert(tx, message(4));
      return repository.updateIfStatus(tx, message(4, { status: 'awaiting_approval' }), 'failed');
    });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error.code).toBe('conflict');
    }
  });

  it('counts only sent messages posted since the given time', async () => {
    const repository = new PgOutboxRepository();
    const count = await rolledBack((tx) =>
      repository.countPostedSince(tx, new Date('2100-01-01T00:00:00.000Z')),
    );
    expect(count).toBe(0);
  });

  function column<T>(value: unknown): T {
    const encoded = jsonbOf<T>(value);
    if (!encoded.ok) {
      throw new Error('fixture JSON must be canonical');
    }
    return encoded.value;
  }

  async function rawInsertFailure(
    status: StoredOutboxMessage['status'],
    approvalId: string | null,
    n: number,
  ): Promise<AppError | null> {
    return rolledBack(async (tx) => {
      const trx = txOf(tx);
      if (approvalId !== null) {
        await trx
          .insertInto('public.approval')
          .values({
            id: approvalId,
            action: 'slack.post',
            payload_hash: `sha256:${'a'.repeat(64)}`,
            destination: 'channel:C1',
            preview: column<ApprovalTable['preview']>({ payload: {} }),
            status: 'issued',
            issued_at: '2030-01-01T00:00:00.000Z',
            expires_at: '2030-01-01T00:15:00.000Z',
          })
          .execute();
      }
      try {
        await trx
          .insertInto('public.slack_outbox')
          .values({
            id: uuid(n),
            idempotency_key: `outbox-check-${n}`,
            destination: column<SlackOutboxTable['destination']>({ type: 'channel', to: 'C1' }),
            payload: column<SlackOutboxTable['payload']>({ text: 'hello' }),
            payload_hash: `sha256:${'b'.repeat(64)}`,
            status,
            approval_token: approvalId,
            posted_at: null,
          })
          .execute();
        return null;
      } catch (error) {
        const mapped = errOf(error, OUTBOX_CHECKS);
        return mapped.ok ? null : mapped.error;
      }
    });
  }

  it('maps the approval CHECK of the table to approval_required', async () => {
    const failure = await rawInsertFailure('approved', null, 20);
    expect(failure?.code).toBe('approval_required');
  });

  it('maps the sent-needs-post-time CHECK of the table to validation_failed', async () => {
    const failure = await rawInsertFailure('sent', uuid(21), 22);
    expect(failure?.code).toBe('validation_failed');
    expect(failure?.message).toBe('a sent outbox message needs a post time');
  });
});
