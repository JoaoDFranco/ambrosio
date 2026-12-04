// SPDX-License-Identifier: Apache-2.0
import type { Tx } from '@ambrosio/app-kit';
import {
  InMemoryUnitOfWork,
  StaticSettings,
  StaticToggles,
  newRecordingLogger,
} from '@ambrosio/app-kit/testing';
import { ApprovalService, type PersistedApprovalToken } from '@ambrosio/app-platform';
import { hashPayload } from '@ambrosio/kernel';
import { describe, expect, it } from 'vitest';

import { createDatabase } from '../db.js';
import { PgUnitOfWork, txOf } from '../unit-of-work.js';
import { PgApprovalRepository } from './platform-approvals.js';
import { RepositoryFailure } from './repository-support.js';

const databaseUrl = process.env['AMBROSIO_TEST_DATABASE_URL'];

const HASH = `sha256:${'a'.repeat(64)}`;

function uuid(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

function token(n: number, overrides: Partial<PersistedApprovalToken> = {}): PersistedApprovalToken {
  return {
    id: uuid(n),
    action: 'slack.post',
    payloadHash: HASH,
    binding: { destination: 'channel:C1' },
    status: 'issued',
    issuedAt: '2030-01-01T00:00:00.000Z',
    expiresAt: '2030-01-01T00:15:00.000Z',
    consumedAt: null,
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

describe('PgApprovalRepository without a database', () => {
  it('rejects a retired action name before any SQL runs', async () => {
    const repository = new PgApprovalRepository();
    const retired = token(1, { action: 'retired.action.name' as PersistedApprovalToken['action'] });
    const failure = await repository
      .insert({ __brand: 'Tx' }, retired, { payload: {} })
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(RepositoryFailure);
    expect((failure as RepositoryFailure).failure.code).toBe('validation_failed');
  });
});

describe.skipIf(!databaseUrl)('PgApprovalRepository', () => {
  async function withDb<T>(fn: (uow: PgUnitOfWork) => Promise<T>): Promise<T> {
    const handle = createDatabase({ connectionString: databaseUrl as string });
    try {
      return await fn(new PgUnitOfWork(handle.db));
    } finally {
      await handle.close();
    }
  }

  async function rolledBack<T>(uow: PgUnitOfWork, fn: (tx: Tx) => Promise<T>): Promise<T> {
    try {
      await uow.run(async (tx) => {
        throw new Rollback(await fn(tx));
      });
    } catch (error) {
      if (error instanceof Rollback) {
        return error.outcome as T;
      }
      throw error;
    }
    throw new Error('transaction did not roll back');
  }

  it('returns null for an unknown id', async () => {
    await withDb(async (uow) => {
      const repository = new PgApprovalRepository();
      const found = await rolledBack(uow, (tx) => repository.findById(tx, uuid(404)));
      expect(found).toBeNull();
    });
  });

  it('round-trips a token with its binding and preview', async () => {
    await withDb(async (uow) => {
      const repository = new PgApprovalRepository();
      const found = await rolledBack(uow, async (tx) => {
        await repository.insert(tx, token(2), { payload: { text: 'hi' }, rendered: 'hi' });
        return repository.findById(tx, uuid(2));
      });
      expect(found?.token.binding).toEqual({ destination: 'channel:C1' });
      expect(found?.token.status).toBe('issued');
      expect(found?.preview).toEqual({ payload: { text: 'hi' }, rendered: 'hi' });
    });
  });

  it('consumes an issued token once and never re-updates a consumed row', async () => {
    await withDb(async (uow) => {
      const repository = new PgApprovalRepository();
      const outcome = await rolledBack(uow, async (tx) => {
        await repository.insert(tx, token(3), { payload: {} });
        const first = await repository.markConsumed(tx, uuid(3), '2030-01-01T00:05:00.000Z');
        const second = await repository.markConsumed(tx, uuid(3), '2030-01-01T00:06:00.000Z');
        await repository.markExpired(tx, uuid(3));
        return { first, second, row: await repository.findById(tx, uuid(3)) };
      });
      expect(outcome.first).toBe(true);
      expect(outcome.second).toBe(false);
      expect(outcome.row?.token.status).toBe('consumed');
      expect(outcome.row?.token.consumedAt).toBe('2030-01-01T00:05:00.000Z');
    });
  });

  it('refuses to consume an expired token and marks it expired', async () => {
    await withDb(async (uow) => {
      const repository = new PgApprovalRepository();
      const outcome = await rolledBack(uow, async (tx) => {
        await repository.insert(tx, token(4), { payload: {} });
        const consumed = await repository.markConsumed(tx, uuid(4), '2030-01-01T00:20:00.000Z');
        await repository.markExpired(tx, uuid(4));
        return { consumed, row: await repository.findById(tx, uuid(4)) };
      });
      expect(outcome.consumed).toBe(false);
      expect(outcome.row?.token.status).toBe('expired');
    });
  });

  it('lets exactly one of two concurrent consumers win', async () => {
    await withDb(async (uow) => {
      const repository = new PgApprovalRepository();
      const id = uuid(5);
      await uow.run((tx) => repository.insert(tx, token(5), { payload: {} }));
      try {
        const attempts = await Promise.all(
          ['2030-01-01T00:01:00.000Z', '2030-01-01T00:02:00.000Z'].map((at) =>
            uow.run((tx) => repository.markConsumed(tx, id, at)),
          ),
        );
        expect(attempts.filter((won) => won)).toHaveLength(1);
      } finally {
        await uow.run(async (tx) => {
          await txOf(tx).deleteFrom('public.approval').where('id', '=', id).execute();
        });
      }
    });
  });

  describe('ApprovalService consuming through the repository', () => {
    const NOW = new Date('2030-01-01T00:05:00.000Z');

    function service(repository: PgApprovalRepository): ApprovalService {
      return new ApprovalService(
        {
          clock: { now: () => new Date(NOW.getTime()) },
          ids: { next: () => uuid(900) },
          uow: new InMemoryUnitOfWork(),
          events: { append: () => Promise.resolve() },
          toggles: new StaticToggles(),
          settings: new StaticSettings(),
          logger: newRecordingLogger(),
        },
        { approvals: repository },
      );
    }

    it('returns approval_invalid for a different payload and leaves the token issued', async () => {
      await withDb(async (uow) => {
        const repository = new PgApprovalRepository();
        const payload = { text: 'hello' };
        const outcome = await rolledBack(uow, async (tx) => {
          await repository.insert(tx, token(6, { payloadHash: hashPayload(payload) }), { payload });
          const consumed = await service(repository).consume(tx, {
            approvalId: uuid(6),
            action: 'slack.post',
            payload: { text: 'goodbye' },
            binding: { destination: 'channel:C1' },
          });
          return { consumed, row: await repository.findById(tx, uuid(6)) };
        });
        expect(outcome.consumed.ok).toBe(false);
        if (!outcome.consumed.ok) {
          expect(outcome.consumed.error.code).toBe('approval_invalid');
        }
        expect(outcome.row?.token.status).toBe('issued');
      });
    });

    it('returns stale when the head SHA moved and leaves the token issued', async () => {
      await withDb(async (uow) => {
        const repository = new PgApprovalRepository();
        const payload = { body: 'looks good' };
        const outcome = await rolledBack(uow, async (tx) => {
          await repository.insert(
            tx,
            token(7, {
              action: 'github.review.colleague',
              payloadHash: hashPayload(payload),
              binding: { headSha: 'aaaaaaa' },
            }),
            { payload },
          );
          const consumed = await service(repository).consume(tx, {
            approvalId: uuid(7),
            action: 'github.review.colleague',
            payload,
            binding: { headSha: 'bbbbbbb' },
          });
          return { consumed, row: await repository.findById(tx, uuid(7)) };
        });
        expect(outcome.consumed.ok).toBe(false);
        if (!outcome.consumed.ok) {
          expect(outcome.consumed.error.code).toBe('stale');
        }
        expect(outcome.row?.token.status).toBe('issued');
      });
    });

    it('consumes a matching colleague review approval exactly once', async () => {
      await withDb(async (uow) => {
        const repository = new PgApprovalRepository();
        const payload = { body: 'looks good' };
        const request = {
          approvalId: uuid(8),
          action: 'github.review.colleague' as const,
          payload,
          binding: { headSha: 'aaaaaaa' },
        };
        const outcome = await rolledBack(uow, async (tx) => {
          await repository.insert(
            tx,
            token(8, {
              action: 'github.review.colleague',
              payloadHash: hashPayload(payload),
              binding: { headSha: 'aaaaaaa' },
            }),
            { payload },
          );
          const first = await service(repository).consume(tx, request);
          const second = await service(repository).consume(tx, request);
          return { first, second };
        });
        expect(outcome.first.ok).toBe(true);
        expect(outcome.second.ok).toBe(false);
        if (!outcome.second.ok) {
          expect(outcome.second.error.code).toBe('approval_used');
        }
      });
    });
  });
});
