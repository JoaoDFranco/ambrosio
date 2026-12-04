// SPDX-License-Identifier: Apache-2.0
// Runs a unit of work so that an expected failure rolls the transaction back.

import type { AppDeps, Tx } from '@ambrosio/app-kit';
import type { Result } from '@ambrosio/kernel';

class RollbackSignal extends Error {
  readonly failure: Result<never>;

  constructor(failure: Result<never>) {
    super('transaction rolled back by an expected failure');
    this.failure = failure;
  }
}

/** The unit of work only rolls back on a throw, so an `err` result is thrown and unwrapped here. */
export async function runAtomic<T>(
  uow: AppDeps['uow'],
  fn: (tx: Tx) => Promise<Result<T>>,
): Promise<Result<T>> {
  try {
    return await uow.run(async (tx) => {
      const result = await fn(tx);
      if (!result.ok) {
        throw new RollbackSignal(result);
      }
      return result;
    });
  } catch (error) {
    if (error instanceof RollbackSignal) {
      return error.failure;
    }
    throw error;
  }
}
