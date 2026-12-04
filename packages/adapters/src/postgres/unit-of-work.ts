// SPDX-License-Identifier: Apache-2.0
/**
 * PostgreSQL unit-of-work with real transactions and opaque Tx handles.
 * Event and state writes share one transaction.
 */

import { AsyncLocalStorage } from 'node:async_hooks';

import { invariant } from '@ambrosio/kernel';
import type { UnitOfWork } from '@ambrosio/app-kit';
import type { Tx } from '@ambrosio/app-kit';
import type { Kysely, Transaction } from 'kysely';
import { sql } from 'kysely';

import type { Database } from './db-types.js';

interface TxMeta {
  readonly trx: Transaction<Database>;
  phase: 'active' | 'settled';
}

const TX_META = new WeakMap<Tx, TxMeta>();
const NEST_DEPTH = new AsyncLocalStorage<number>();

function createTx(): Tx {
  return { __brand: 'Tx' } satisfies Tx;
}

function settleTx(tx: Tx): void {
  const meta = TX_META.get(tx);
  if (meta !== undefined) {
    meta.phase = 'settled';
  }
}

/** Unwraps an opaque transaction handle to the underlying Kysely transaction. */
export function txOf(tx: Tx): Transaction<Database> {
  const meta = TX_META.get(tx);
  invariant(meta !== undefined, 'unknown transaction handle');
  invariant(meta.phase === 'active', 'transaction handle is no longer active');
  return meta.trx;
}

/** Runs work inside PostgreSQL transactions. */
export class PgUnitOfWork implements UnitOfWork {
  private readonly db: Kysely<Database>;

  constructor(db: Kysely<Database>) {
    this.db = db;
  }

  async run<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    const depth = NEST_DEPTH.getStore() ?? 0;
    invariant(depth === 0, 'nested transactions are not supported');
    return NEST_DEPTH.run(depth + 1, () =>
      this.db.transaction().execute(async (trx) => {
        const tx = createTx();
        TX_META.set(tx, { trx, phase: 'active' });
        try {
          const value = await fn(tx);
          settleTx(tx);
          return value;
        } catch (error) {
          settleTx(tx);
          throw error;
        }
      }),
    );
  }

  async read<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    const depth = NEST_DEPTH.getStore() ?? 0;
    invariant(depth === 0, 'nested transactions are not supported');
    return NEST_DEPTH.run(depth + 1, () =>
      this.db.transaction().execute(async (trx) => {
        await sql`set transaction read only`.execute(trx);
        const tx = createTx();
        TX_META.set(tx, { trx, phase: 'active' });
        try {
          return await fn(tx);
        } finally {
          settleTx(tx);
        }
      }),
    );
  }
}
