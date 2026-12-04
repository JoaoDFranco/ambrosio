// SPDX-License-Identifier: Apache-2.0
// Runs a Result-returning callback inside a unit of work and rolls back when it fails.

import type { Tx, UnitOfWork } from '@ambrosio/app-kit';
import { err, type AppError, type Result } from '@ambrosio/kernel';

class TxAbort extends Error {
  readonly failure: AppError;

  constructor(failure: AppError) {
    super(failure.message);
    this.failure = failure;
  }
}

/** Commits only when the callback returns ok; an err result rolls the transaction back. */
export async function runOrRollback<T>(
  uow: UnitOfWork,
  fn: (tx: Tx) => Promise<Result<T, AppError>>,
): Promise<Result<T, AppError>> {
  try {
    return await uow.run(async (tx) => {
      const result = await fn(tx);
      if (!result.ok) {
        throw new TxAbort(result.error);
      }
      return result;
    });
  } catch (error) {
    if (error instanceof TxAbort) {
      return err(error.failure);
    }
    throw error;
  }
}
