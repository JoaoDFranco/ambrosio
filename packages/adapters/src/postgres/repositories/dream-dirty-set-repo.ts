// SPDX-License-Identifier: Apache-2.0
/**
 * Queue of units the next Dream run must reconsider. Entries are added on the review pool inside
 * the transaction that records the cause, so a source reclassification or a contest recheck and its
 * queue entries commit together. The Dream reader deletes the entries it has handled.
 */

import type { Tx } from '@ambrosio/app-kit';
import type { DreamDirtySet } from '@ambrosio/app-knowledge';
import { appError, err, ok, type Result } from '@ambrosio/kernel';
import { sql } from 'kysely';

import { txOf } from '../unit-of-work.js';
import { isUuid } from './knowledge-rows.js';
import { errOf } from './repository-support.js';

const REASONS: readonly string[] = ['source_event', 'contest_recheck'];

export class PgDreamDirtySet implements DreamDirtySet {
  /** Queues each existing unit once per reason; a repeat add and an unknown unit change nothing. */
  async add(
    tx: Tx,
    unitIds: readonly string[],
    reason: 'source_event' | 'contest_recheck',
  ): Promise<Result<void>> {
    if (!REASONS.includes(reason) || !unitIds.every(isUuid)) {
      return err(
        appError('validation_failed', 'the dirty set needs unit UUIDs and a known reason'),
      );
    }
    if (unitIds.length === 0) {
      return ok(undefined);
    }
    try {
      await sql`
        INSERT INTO work.dream_dirty_unit (workspace_id, unit_id, reason)
        SELECT u.workspace_id, u.id, ${reason}
        FROM brain.knowledge_unit u
        WHERE u.id = ANY (${[...new Set(unitIds)]}::uuid[])
        ON CONFLICT (unit_id, reason) DO NOTHING
      `.execute(txOf(tx));
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }
}
