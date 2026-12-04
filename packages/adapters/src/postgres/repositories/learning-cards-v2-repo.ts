// SPDX-License-Identifier: Apache-2.0
/**
 * PostgreSQL repository for revision-bound learning cards on the app pool. A card quizzes one exact
 * knowledge revision, a unit keeps at most one active card and a suspended card is skipped. The
 * repository writes the learning card table only: a card review changes scheduling columns and
 * never reaches a knowledge unit.
 *
 * The card table has no columns for the card front, the unit key, the revision number or the
 * workspace, so they travel in the scheduling state column next to the FSRS state.
 */

import type { Tx } from '@ambrosio/app-kit';
import type { LearningCardV2Repository, StoredCardV2 } from '@ambrosio/app-learning';
import { appError, err, ok, type Iso8601, type Result } from '@ambrosio/kernel';
import { sql } from 'kysely';

import { txOf } from '../unit-of-work.js';
import { isUuid } from './knowledge-rows.js';
import { errOf, isoOf } from './repository-support.js';

type FsrsState = StoredCardV2['fsrsState'];
type CardFront = StoredCardV2['front'];
type EnsureCardInput = Parameters<LearningCardV2Repository['ensureCard']>[1];

/** Scheduling column content of a card written by the revision-bound writers. */
export type CardStateEnvelope = {
  readonly v: 1 | 2;
  readonly workspaceId: string;
  readonly unitKey?: string;
  readonly rev?: number;
  readonly front?: CardFront;
  readonly fsrs: FsrsState;
};

type CardRow = {
  id: string;
  unit_id: string;
  unit_revision_id: string | null;
  study_project_id: string | null;
  fsrs_state: unknown;
  due_at: Date;
  suspended_at: Date | null;
};

const CARD_COLUMNS = sql`
  c.id, c.unit_id, c.unit_revision_id, c.study_project_id, c.fsrs_state, c.due_at, c.suspended_at
`;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFsrsState(value: unknown): value is FsrsState {
  return (
    isRecord(value) &&
    typeof value['due'] === 'string' &&
    ['stability', 'difficulty', 'elapsed_days', 'scheduled_days', 'reps', 'lapses', 'state'].every(
      (key) => typeof value[key] === 'number',
    )
  );
}

function isFront(value: unknown): value is CardFront {
  return (
    isRecord(value) &&
    value['mode'] === 'active-recall' &&
    typeof value['prompt'] === 'string' &&
    typeof value['answer'] === 'string'
  );
}

/**
 * Reads the scheduling column. Rows written before the envelope existed hold the bare FSRS state
 * and have no workspace, so the workspace is empty for them.
 */
export function decodeCardState(stored: unknown): Result<CardStateEnvelope> {
  if (isRecord(stored) && isFsrsState(stored['fsrs'])) {
    const workspaceId = stored['workspaceId'];
    return ok({
      v: stored['v'] === 1 ? 1 : 2,
      workspaceId: typeof workspaceId === 'string' ? workspaceId : '',
      ...(typeof stored['unitKey'] === 'string' ? { unitKey: stored['unitKey'] } : {}),
      ...(typeof stored['rev'] === 'number' ? { rev: stored['rev'] } : {}),
      ...(isFront(stored['front']) ? { front: stored['front'] } : {}),
      fsrs: stored['fsrs'],
    });
  }
  if (isFsrsState(stored)) {
    return ok({ v: 1, workspaceId: '', fsrs: stored });
  }
  return err(appError('schema_mismatch', 'stored card state does not match its shape'));
}

function cardFromRow(row: CardRow): Result<StoredCardV2> {
  const state = decodeCardState(row.fsrs_state);
  if (!state.ok) {
    return state;
  }
  const { unitKey, rev, front } = state.value;
  if (
    row.unit_revision_id === null ||
    unitKey === undefined ||
    rev === undefined ||
    front === undefined
  ) {
    return err(appError('schema_mismatch', 'stored card is not bound to a unit revision'));
  }
  return ok({
    id: row.id,
    workspaceId: state.value.workspaceId,
    unitId: row.unit_id,
    unitRevisionId: row.unit_revision_id,
    unitKey,
    rev,
    studyProjectId: row.study_project_id,
    front,
    fsrsState: state.value.fsrs,
    dueAt: isoOf(row.due_at),
    suspendedAt: row.suspended_at === null ? null : isoOf(row.suspended_at),
  });
}

function newCardState(now: Date): FsrsState {
  return {
    due: now.toISOString(),
    stability: 0,
    difficulty: 0,
    elapsed_days: 0,
    scheduled_days: 0,
    reps: 0,
    lapses: 0,
    state: 0,
  };
}

function invalidId(what: string): Result<never> {
  return err(appError('validation_failed', `${what} must be a uuid`));
}

export type LearningCardsV2Options = {
  /** Supplies the due time of a new card; defaults to the system clock. */
  readonly now?: () => Date;
};

export class PgLearningCardsV2Repository implements LearningCardV2Repository {
  private readonly now: () => Date;

  constructor(options: LearningCardsV2Options = {}) {
    this.now = options.now ?? (() => new Date());
  }

  async ensureCard(tx: Tx, c: EnsureCardInput): Promise<Result<StoredCardV2>> {
    if (!isUuid(c.unitId) || !isUuid(c.unitRevisionId)) {
      return invalidId('unit and revision ids');
    }
    if (c.studyProjectId !== null && !isUuid(c.studyProjectId)) {
      return invalidId('study project id');
    }
    if (!Number.isInteger(c.rev) || c.rev < 1) {
      return err(appError('validation_failed', 'a revision number is a positive integer'));
    }
    try {
      const trx = txOf(tx);
      const created = this.now();
      const envelope: CardStateEnvelope = {
        v: 2,
        workspaceId: c.workspaceId,
        unitKey: c.unitKey,
        rev: c.rev,
        front: c.front,
        fsrs: newCardState(created),
      };
      await sql`
        INSERT INTO public.learning_card (unit_id, unit_revision_id, study_project_id, fsrs_state, due_at)
        VALUES (
          ${c.unitId}::uuid, ${c.unitRevisionId}::uuid, ${c.studyProjectId}::uuid,
          ${JSON.stringify(envelope)}::jsonb, ${created}
        )
        ON CONFLICT (unit_id) WHERE suspended_at IS NULL DO NOTHING
      `.execute(trx);
      const result = await sql<CardRow>`
        SELECT ${CARD_COLUMNS} FROM public.learning_card c
        WHERE c.unit_id = ${c.unitId}::uuid AND c.suspended_at IS NULL
      `.execute(trx);
      const row = result.rows[0];
      return row === undefined
        ? err(appError('not_found', 'card row missing after insert'))
        : cardFromRow(row);
    } catch (error) {
      return errOf(error);
    }
  }

  async suspendForUnit(tx: Tx, unitId: string, at: Iso8601): Promise<Result<readonly string[]>> {
    if (!isUuid(unitId)) {
      return invalidId('unit id');
    }
    const suspendedAt = new Date(at);
    if (Number.isNaN(suspendedAt.getTime())) {
      return err(appError('validation_failed', 'suspension time is not a timestamp'));
    }
    try {
      const result = await sql<{ id: string }>`
        UPDATE public.learning_card
        SET suspended_at = ${suspendedAt}, updated_at = now()
        WHERE unit_id = ${unitId}::uuid AND suspended_at IS NULL
        RETURNING id
      `.execute(txOf(tx));
      return ok(result.rows.map((row) => row.id).sort());
    } catch (error) {
      return errOf(error);
    }
  }

  async due(
    tx: Tx,
    workspaceId: string,
    now: Date,
    limit: number,
    studyProjectId?: string,
  ): Promise<Result<readonly StoredCardV2[]>> {
    if (studyProjectId !== undefined && !isUuid(studyProjectId)) {
      return invalidId('study project id');
    }
    const bounded = Math.max(0, Math.floor(limit));
    try {
      const result = await sql<CardRow>`
        SELECT ${CARD_COLUMNS} FROM public.learning_card c
        WHERE c.suspended_at IS NULL
          AND c.due_at <= ${now}
          AND c.fsrs_state ->> 'workspaceId' = ${workspaceId}
          AND c.fsrs_state ? 'front'
          AND (${studyProjectId ?? null}::uuid IS NULL OR c.study_project_id = ${studyProjectId ?? null}::uuid)
        ORDER BY c.due_at, c.id
        LIMIT ${bounded}
      `.execute(txOf(tx));
      const cards: StoredCardV2[] = [];
      for (const row of result.rows) {
        const card = cardFromRow(row);
        if (!card.ok) {
          return card;
        }
        cards.push(card.value);
      }
      return ok(cards);
    } catch (error) {
      return errOf(error);
    }
  }

  async review(tx: Tx, id: string, fsrsState: FsrsState, dueAt: Date): Promise<Result<void>> {
    if (!isUuid(id)) {
      return invalidId('card id');
    }
    try {
      const result = await sql<{ id: string }>`
        UPDATE public.learning_card
        SET fsrs_state = fsrs_state || jsonb_build_object('fsrs', ${JSON.stringify(fsrsState)}::jsonb),
            due_at = ${dueAt}, updated_at = now()
        WHERE id = ${id}::uuid AND suspended_at IS NULL
        RETURNING id
      `.execute(txOf(tx));
      return result.rows.length === 0
        ? err(appError('not_found', 'no active card with this id'))
        : ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  async get(tx: Tx, id: string): Promise<Result<StoredCardV2 | null>> {
    if (!isUuid(id)) {
      return ok(null);
    }
    try {
      const result = await sql<CardRow>`
        SELECT ${CARD_COLUMNS} FROM public.learning_card c WHERE c.id = ${id}::uuid
      `.execute(txOf(tx));
      const row = result.rows[0];
      if (row === undefined) {
        return ok(null);
      }
      return cardFromRow(row);
    } catch (error) {
      return errOf(error);
    }
  }
}
