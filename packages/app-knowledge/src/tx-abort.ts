// SPDX-License-Identifier: Apache-2.0
// Rolls a unit of work back when its callback returns a failed result.

import type { Tx, UnitOfWork } from '@ambrosio/app-kit';
import { err, type AppError, type Result } from '@ambrosio/kernel';

/** Carries a failed result out of a unit-of-work callback so the adapter rolls back. */
class ResultAbort extends Error {
  readonly failure: AppError;

  constructor(failure: AppError) {
    super(failure.message);
    this.failure = failure;
  }
}

/**
 * `UnitOfWork.run` commits whenever its callback resolves and rolls back only when it throws, while
 * services return failed results. This runs `fn` inside `uow.run`, throws a private abort carrying
 * the failure when `fn` returns one (so the adapter rolls back), and returns that failure outside
 * the callback. Every other throw propagates unchanged.
 */
export async function runOrRollback<T>(
  uow: UnitOfWork,
  fn: (tx: Tx) => Promise<Result<T>>,
): Promise<Result<T>> {
  try {
    return await uow.run(async (tx) => {
      const result = await fn(tx);
      if (!result.ok) {
        throw new ResultAbort(result.error);
      }
      return result;
    });
  } catch (error) {
    if (error instanceof ResultAbort) {
      return err(error.failure);
    }
    throw error;
  }
}
