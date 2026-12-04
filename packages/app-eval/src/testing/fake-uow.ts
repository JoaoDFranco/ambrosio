// SPDX-License-Identifier: Apache-2.0
// An eval-pool unit of work that counts open transactions, so tests can assert that no
// transaction is held across a model or judge call.

import type { EvalTx, EvalUnitOfWork } from '../ports/eval';

export class FakeEvalUnitOfWork implements EvalUnitOfWork {
  private open = 0;
  private started = 0;

  /** Transactions open right now. */
  get openTransactions(): number {
    return this.open;
  }

  /** Transactions started since construction. */
  get transactionsStarted(): number {
    return this.started;
  }

  async run<T>(fn: (tx: EvalTx) => Promise<T>): Promise<T> {
    this.open += 1;
    this.started += 1;
    try {
      return await fn({ __brand: 'Tx', __evalRole: 'eval' });
    } finally {
      this.open -= 1;
    }
  }
}
