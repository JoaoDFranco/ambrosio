// SPDX-License-Identifier: Apache-2.0
// Journalled provider write: the in-flight row is committed before the call and the outcome after.

import type { ApprovalReceipt, AppDeps } from '@ambrosio/app-kit';
import { toIso, type AppError, type Result } from '@ambrosio/kernel';

import type {
  TicketOperationRepository,
  TicketWriteContext,
} from './ports/ticket-provider-port';

export type WriteOutcome =
  | { readonly kind: 'succeeded'; readonly key: string; readonly response: unknown }
  | { readonly kind: 'unknown'; readonly error: AppError }
  | { readonly kind: 'failed'; readonly error: AppError };

export type JournalledOperation = {
  readonly id: string;
  readonly idempotencyKey: string;
  readonly approvalId: string | null;
};

/**
 * Commits `in_flight` (counting the attempt), runs the provider call outside any transaction and
 * commits the observed outcome. An `unknown_outcome` answer, or a journal failure after a call was
 * sent, leaves the row `unknown` so a human decides; nothing is resent automatically.
 */
export async function runJournaledWrite(
  deps: AppDeps,
  operations: TicketOperationRepository,
  op: JournalledOperation,
  receipt: ApprovalReceipt,
  call: (write: TicketWriteContext) => Promise<Result<{ key: string; response: unknown }>>,
): Promise<WriteOutcome> {
  const flagged = await deps.uow.run(async (tx) =>
    operations.markInFlight(tx, op.id, op.approvalId ?? receipt.approvalId),
  );
  if (!flagged.ok) {
    return { kind: 'failed', error: flagged.error };
  }
  const write: TicketWriteContext = {
    receipt,
    idempotencyKey: op.idempotencyKey,
    operationId: op.id,
  };
  const result = await call(write);
  const executedAt = toIso(deps.clock.now());
  if (result.ok) {
    const recorded = await deps.uow.run(async (tx) =>
      operations.markOutcome(tx, op.id, {
        status: 'succeeded',
        response: result.value.response,
        targetKey: result.value.key,
        executedAt,
      }),
    );
    if (!recorded.ok) {
      return { kind: 'unknown', error: recorded.error };
    }
    return { kind: 'succeeded', key: result.value.key, response: result.value.response };
  }
  const unobserved = result.error.code === 'unknown_outcome';
  const recorded = await deps.uow.run(async (tx) =>
    operations.markOutcome(tx, op.id, {
      status: unobserved ? 'unknown' : 'failed',
      response: { code: result.error.code, message: result.error.message },
      targetKey: null,
      executedAt: unobserved ? null : executedAt,
    }),
  );
  if (!recorded.ok) {
    return { kind: 'unknown', error: recorded.error };
  }
  return unobserved
    ? { kind: 'unknown', error: result.error }
    : { kind: 'failed', error: result.error };
}
