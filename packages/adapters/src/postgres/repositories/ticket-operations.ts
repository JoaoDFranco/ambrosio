// SPDX-License-Identifier: Apache-2.0
/**
 * PostgreSQL ticket operation log on the app pool. Each row is one provider write keyed by a
 * unique idempotency key. Every transition is a conditional update, so two writers can never move
 * the same row twice, and no method deletes or compensates a row. A row left `unknown` is never
 * resent from here; the publisher looks the work up at the provider first.
 */

import type { Tx } from '@ambrosio/app-kit';
import type {
  NewTicketOperation,
  TicketOperationOutcome,
  TicketOperationRepository,
} from '@ambrosio/app-tickets';
import { appError, err, ok, type Result } from '@ambrosio/kernel';
import type { TicketOperation } from '@ambrosio/schemas';
import type { Insertable, Selectable, Updateable } from 'kysely';

import type { WorkTicketOperationTable } from '../db-types.js';
import { txOf } from '../unit-of-work.js';
import { errOf, isoOf, jsonbOf } from './repository-support.js';

function operationOf(row: Selectable<WorkTicketOperationTable>): TicketOperation {
  return {
    id: row.id,
    projectId: row.project_id,
    provider: row.provider,
    planId: row.plan_id,
    draftId: row.draft_id,
    opKind: row.op_kind,
    step: row.step,
    targetKey: row.target_key,
    idempotencyKey: row.idempotency_key,
    payloadHash: row.payload_hash,
    status: row.status,
    attempts: row.attempts,
    approvalId: row.approval_id,
    executedAt: row.executed_at === null ? null : isoOf(row.executed_at),
  };
}

/** Kysely implementation of {@link TicketOperationRepository}; wire it with the app pool. */
export class PgTicketOperationRepository implements TicketOperationRepository {
  /** Stores a pending operation; an existing idempotency key is a `conflict`. */
  async insertPending(tx: Tx, row: NewTicketOperation): Promise<Result<TicketOperation>> {
    const request = jsonbOf<WorkTicketOperationTable['request']>({});
    if (!request.ok) {
      return err(request.error);
    }
    const values: Insertable<WorkTicketOperationTable> = {
      id: row.id,
      project_id: row.projectId,
      provider: row.provider,
      plan_id: row.planId,
      draft_id: row.draftId,
      op_kind: row.opKind,
      step: row.step,
      target_key: row.targetKey,
      request: request.value,
      payload_hash: row.payloadHash,
      idempotency_key: row.idempotencyKey,
      status: 'pending',
    };
    try {
      const inserted = await txOf(tx)
        .insertInto('work.ticket_operation')
        .values(values)
        .onConflict((conflict) => conflict.column('idempotency_key').doNothing())
        .returningAll()
        .executeTakeFirst();
      if (inserted === undefined) {
        return err(
          appError('conflict', 'a ticket operation with this idempotency key already exists'),
        );
      }
      return ok(operationOf(inserted));
    } catch (error) {
      return errOf(error);
    }
  }

  /**
   * Moves a pending or failed row to `in_flight`, binds the consumed approval and counts the
   * attempt. A row in any other state is a `conflict`.
   */
  async markInFlight(tx: Tx, id: string, approvalId: string): Promise<Result<void>> {
    if (approvalId.length === 0) {
      return err(appError('approval_required', 'a ticket write needs a consumed approval'));
    }
    try {
      const trx = txOf(tx);
      const moved = await trx
        .updateTable('work.ticket_operation')
        .set((eb) => ({
          status: 'in_flight',
          approval_id: approvalId,
          attempts: eb('attempts', '+', 1),
        }))
        .where('id', '=', id)
        .where('status', 'in', ['pending', 'failed'])
        .returning('id')
        .executeTakeFirst();
      if (moved !== undefined) {
        return ok(undefined);
      }
      return err(await this.missOrConflict(tx, id, 'only a pending or failed operation can start'));
    } catch (error) {
      return errOf(error);
    }
  }

  /**
   * Records how an in-flight operation ended. A create step cannot succeed without the key the
   * provider assigned, either given here or already recorded on the row.
   */
  async markOutcome(tx: Tx, id: string, outcome: TicketOperationOutcome): Promise<Result<void>> {
    try {
      const trx = txOf(tx);
      const current = await trx
        .selectFrom('work.ticket_operation')
        .selectAll()
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirst();
      if (current === undefined) {
        return err(appError('not_found', 'ticket operation not found'));
      }
      if (current.status !== 'in_flight') {
        return err(appError('conflict', 'only an in-flight operation can record an outcome'));
      }
      if (
        outcome.status === 'succeeded' &&
        current.step === 'create' &&
        outcome.targetKey === null &&
        current.target_key === null
      ) {
        return err(
          appError('validation_failed', 'a create operation cannot succeed without a ticket key'),
        );
      }
      const patch: Updateable<WorkTicketOperationTable> = {
        status: outcome.status,
        executed_at: outcome.executedAt,
      };
      if (outcome.response !== undefined && outcome.response !== null) {
        const response = jsonbOf<NonNullable<WorkTicketOperationTable['response']>>(
          outcome.response,
        );
        if (!response.ok) {
          return err(response.error);
        }
        patch.response = response.value;
      }
      if (outcome.targetKey !== null) {
        patch.target_key = outcome.targetKey;
      }
      const updated = await trx
        .updateTable('work.ticket_operation')
        .set(patch)
        .where('id', '=', id)
        .where('status', '=', 'in_flight')
        .returning('id')
        .executeTakeFirst();
      if (updated === undefined) {
        return err(appError('conflict', 'ticket operation changed concurrently'));
      }
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  async get(tx: Tx, id: string): Promise<Result<TicketOperation | null>> {
    try {
      const row = await txOf(tx)
        .selectFrom('work.ticket_operation')
        .selectAll()
        .where('id', '=', id)
        .executeTakeFirst();
      return ok(row === undefined ? null : operationOf(row));
    } catch (error) {
      return errOf(error);
    }
  }

  async listByPlan(tx: Tx, planId: string): Promise<Result<readonly TicketOperation[]>> {
    try {
      const rows = await txOf(tx)
        .selectFrom('work.ticket_operation')
        .selectAll()
        .where('plan_id', '=', planId)
        .orderBy('created_at', 'asc')
        .orderBy('id', 'asc')
        .execute();
      return ok(rows.map(operationOf));
    } catch (error) {
      return errOf(error);
    }
  }

  async findByIdempotencyKey(tx: Tx, key: string): Promise<Result<TicketOperation | null>> {
    try {
      const row = await txOf(tx)
        .selectFrom('work.ticket_operation')
        .selectAll()
        .where('idempotency_key', '=', key)
        .executeTakeFirst();
      return ok(row === undefined ? null : operationOf(row));
    } catch (error) {
      return errOf(error);
    }
  }

  /** In-flight and unknown operations, oldest first, for the recovery pass. */
  async listRecoverable(tx: Tx, projectId?: string): Promise<Result<readonly TicketOperation[]>> {
    try {
      let query = txOf(tx)
        .selectFrom('work.ticket_operation')
        .selectAll()
        .where('status', 'in', ['in_flight', 'unknown']);
      if (projectId !== undefined) {
        query = query.where('project_id', '=', projectId);
      }
      const rows = await query.orderBy('created_at', 'asc').orderBy('id', 'asc').execute();
      return ok(rows.map(operationOf));
    } catch (error) {
      return errOf(error);
    }
  }

  private async missOrConflict(tx: Tx, id: string, conflictMessage: string) {
    const existing = await txOf(tx)
      .selectFrom('work.ticket_operation')
      .select('id')
      .where('id', '=', id)
      .executeTakeFirst();
    return existing === undefined
      ? appError('not_found', 'ticket operation not found')
      : appError('conflict', conflictMessage);
  }
}
