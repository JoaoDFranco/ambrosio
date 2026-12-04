// SPDX-License-Identifier: Apache-2.0
// Short eval-pool transactions that roll back when the callback returns a failed result.

import { err, type AppError, type Result } from '@ambrosio/kernel';

import type { EvalTx, EvalUnitOfWork } from './ports/eval';

/** Carries a failed result out of a unit-of-work callback so the adapter rolls back. */
class EvalResultAbort extends Error {
  readonly failure: AppError;

  constructor(failure: AppError) {
    super(failure.message);
    this.failure = failure;
  }
}

/**
 * `EvalUnitOfWork.run` commits whenever its callback resolves and rolls back only when it throws,
 * while services return failed results. This throws a private abort carrying the failure when the
 * callback returns one, so the adapter rolls back, and returns that failure outside the callback.
 * Every other throw propagates unchanged.
 */
export async function inEvalTx<T>(
  uow: EvalUnitOfWork,
  fn: (tx: EvalTx) => Promise<Result<T>>,
): Promise<Result<T>> {
  try {
    return await uow.run(async (tx) => {
      const result = await fn(tx);
      if (!result.ok) {
        throw new EvalResultAbort(result.error);
      }
      return result;
    });
  } catch (error) {
    if (error instanceof EvalResultAbort) {
      return err(error.failure);
    }
    throw error;
  }
}
