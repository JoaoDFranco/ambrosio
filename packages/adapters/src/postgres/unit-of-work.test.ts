// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import type { Tx } from '@ambrosio/app-kit';
import { InvariantError } from '@ambrosio/kernel';

import { createDatabase } from './db.js';
import { PgUnitOfWork, txOf } from './unit-of-work.js';

const configuredTestUrl = process.env.AMBROSIO_TEST_DATABASE_URL;
const dbDescribe = configuredTestUrl ? describe : describe.skip;

dbDescribe('[db] PgUnitOfWork', () => {
  it('rolls back a rejected run and rethrows the original error', async () => {
    const handle = createDatabase({ connectionString: configuredTestUrl as string });
    const uow = new PgUnitOfWork(handle.db);
    const marker = `uow-rollback-${Date.now()}`;
    try {
      await expect(
        uow.run(async (tx) => {
          await txOf(tx)
            .insertInto('public.job')
            .values({
              kind: marker,
              payload: { marker: true },
              max_attempts: 5,
            })
            .execute();
          throw new Error('boom');
        }),
      ).rejects.toThrow('boom');

      const rows = await handle.db
        .selectFrom('public.job')
        .select('id')
        .where('kind', '=', marker)
        .execute();
      expect(rows).toHaveLength(0);
    } finally {
      await handle.close();
    }
  });

  it('rejects writes inside read()', async () => {
    const handle = createDatabase({ connectionString: configuredTestUrl as string });
    const uow = new PgUnitOfWork(handle.db);
    try {
      await expect(
        uow.read(async (tx) => {
          await txOf(tx)
            .insertInto('public.job')
            .values({
              kind: 'read-only-blocked',
              payload: { blocked: true },
              max_attempts: 5,
            })
            .execute();
        }),
      ).rejects.toThrow(/read-only/i);
    } finally {
      await handle.close();
    }
  });

  it('using a Tx after its run settled or nesting run fails with an invariant error', async () => {
    const handle = createDatabase({ connectionString: configuredTestUrl as string });
    const uow = new PgUnitOfWork(handle.db);
    let leaked: Tx | undefined;
    try {
      await uow.run(async (tx) => {
        leaked = tx;
        await Promise.resolve();
      });
      expect(() => txOf(leaked as Tx)).toThrow(InvariantError);

      await expect(
        uow.run(async () => {
          await expect(
            uow.run(async () => {
              await Promise.resolve();
              return undefined;
            }),
          ).rejects.toBeInstanceOf(InvariantError);
        }),
      ).resolves.toBeUndefined();
    } finally {
      await handle.close();
    }
  });
});

describe('PgUnitOfWork tx safety', () => {
  it('rejects a foreign Tx handle', () => {
    const foreign = { __brand: 'Tx' } as Tx;
    expect(() => txOf(foreign)).toThrow(/unknown transaction handle/);
  });
});
