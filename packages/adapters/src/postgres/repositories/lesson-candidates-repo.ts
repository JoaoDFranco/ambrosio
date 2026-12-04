// SPDX-License-Identifier: Apache-2.0
/**
 * PostgreSQL lesson candidates on the Dream pool. A candidate is a synthetic observation: it is keyed
 * by trigger and action, never names a person and promotes only through a human decision.
 *
 * The table keeps the observed work items as one set, the number of positive ones and no column
 * for the held-out evaluation flag. The repository therefore stores the positive work items first
 * in the work-item array (the count says how many), and records a passed held-out evaluation with
 * a reserved all-zero entry at the end of the array. A save merges with the stored candidate as
 * sets, so repeating a work item never raises a count.
 */

import type { Tx, UseCaseContext } from '@ambrosio/app-kit';
import type { LessonCandidateRepository } from '@ambrosio/app-learning';
import { appError, err, ok, type Iso8601, type Result } from '@ambrosio/kernel';
import { LessonCandidateV2Schema, type LessonCandidateV2 } from '@ambrosio/schemas';
import { Value } from '@sinclair/typebox/value';
import { sql } from 'kysely';

import { txOf } from '../unit-of-work.js';
import { isUuid } from './knowledge-rows.js';
import { errOf, isoOf } from './repository-support.js';

const HELD_OUT_MARKER = '00000000-0000-0000-0000-000000000000';
const PERIOD_PATTERN = /^[0-9]{4}(-[0-9]{2}(-[0-9]{2})?)?$/;

type LessonRow = {
  id: string;
  trigger: string;
  action: string;
  outcome: string;
  limits: string | null;
  signal_type: LessonCandidateV2['signalType'];
  work_item_ids: string[];
  episode_ids: string[];
  from_retry: boolean;
  positive_work_items: number;
  status: string;
  created_at: Date | string;
};

const LESSON_COLUMNS = sql`
  c.id, c.trigger, c.action, c.outcome, c.limits, c.signal_type, c.work_item_ids, c.episode_ids,
  c.from_retry, c.positive_work_items, c.status, c.created_at
`;

function sortedUnique(values: readonly string[]): string[] {
  return [...new Set(values)].sort();
}

function candidateFromRow(row: LessonRow): Result<LessonCandidateV2> {
  const passedHeldOutEval = row.work_item_ids.includes(HELD_OUT_MARKER);
  const ids = row.work_item_ids.filter((id) => id !== HELD_OUT_MARKER);
  const status = row.status === 'promoted' || row.status === 'archived' ? row.status : 'open';
  const candidate = {
    id: row.id,
    trigger: row.trigger,
    action: row.action,
    observedOutcome: row.outcome,
    limits: row.limits,
    signalType: row.signal_type,
    authorityClass: 'synthetic' as const,
    workItemIds: sortedUnique(ids),
    positiveWorkItemIds: sortedUnique(ids.slice(0, row.positive_work_items)),
    episodeIds: sortedUnique(row.episode_ids),
    fromRetry: row.from_retry,
    passedHeldOutEval,
    status,
    createdAt: isoOf(row.created_at),
  };
  return Value.Check(LessonCandidateV2Schema, candidate)
    ? ok(candidate)
    : err(appError('schema_mismatch', 'stored lesson candidate does not match its schema'));
}

type StoredLists = {
  readonly workItemIds: string[];
  readonly positiveCount: number;
};

function encodeLists(candidate: LessonCandidateV2): StoredLists {
  const positives = sortedUnique(candidate.positiveWorkItemIds);
  const positiveSet = new Set(positives);
  const others = sortedUnique(candidate.workItemIds).filter((id) => !positiveSet.has(id));
  const workItemIds = [...positives, ...others];
  if (candidate.passedHeldOutEval) {
    workItemIds.push(HELD_OUT_MARKER);
  }
  return { workItemIds, positiveCount: positives.length };
}

function storedStatus(status: LessonCandidateV2['status']): string {
  return status === 'open' ? 'candidate' : status;
}

function union(left: readonly string[], right: readonly string[]): string[] {
  return sortedUnique([...left, ...right]);
}

function mergeStatus(
  stored: LessonCandidateV2['status'],
  incoming: LessonCandidateV2['status'],
): LessonCandidateV2['status'] {
  return stored !== 'open' && incoming === 'open' ? stored : incoming;
}

function validIds(candidate: LessonCandidateV2): boolean {
  return [
    candidate.id,
    ...candidate.workItemIds,
    ...candidate.positiveWorkItemIds,
    ...candidate.episodeIds,
  ].every((id) => isUuid(id) && id !== HELD_OUT_MARKER);
}

export class PgLessonCandidatesRepository implements LessonCandidateRepository {
  async findByIdentity(
    tx: Tx,
    _ctx: UseCaseContext,
    identity: { readonly trigger: string; readonly action: string },
  ): Promise<Result<LessonCandidateV2 | null>> {
    try {
      const result = await sql<LessonRow>`
        SELECT ${LESSON_COLUMNS}
        FROM work.lesson_candidate c
        WHERE c.trigger = ${identity.trigger} AND c.action = ${identity.action}
        ORDER BY c.created_at, c.id
        LIMIT 1
      `.execute(txOf(tx));
      const row = result.rows[0];
      return row === undefined ? ok(null) : candidateFromRow(row);
    } catch (error) {
      return errOf(error);
    }
  }

  /**
   * Stores the candidate, merging with the candidate that has the same identity when one exists.
   * Work items, positive work items and episodes merge as sets, the retry and held-out flags only
   * ever turn on, and a promoted or archived candidate is not reopened by a later save.
   */
  async save(tx: Tx, _ctx: UseCaseContext, candidate: LessonCandidateV2): Promise<Result<void>> {
    if (!validIds(candidate)) {
      return err(appError('validation_failed', 'the lesson candidate ids must be UUIDs'));
    }
    try {
      const db = txOf(tx);
      await sql`
        SELECT pg_advisory_xact_lock(
          hashtextextended(${`lesson:${candidate.trigger}\u001f${candidate.action}`}, 0)
        )
      `.execute(db);
      const found = await sql<LessonRow>`
        SELECT ${LESSON_COLUMNS}
        FROM work.lesson_candidate c
        WHERE c.id = ${candidate.id}::uuid
          OR (c.trigger = ${candidate.trigger} AND c.action = ${candidate.action})
        ORDER BY (c.id = ${candidate.id}::uuid) DESC, c.created_at, c.id
        LIMIT 1
        FOR UPDATE
      `.execute(db);
      const row = found.rows[0];
      if (row === undefined) {
        const lists = encodeLists(candidate);
        await sql`
          INSERT INTO work.lesson_candidate (
            id, trigger, action, outcome, limits, signal_type, authority_class, work_item_ids,
            episode_ids, from_retry, positive_work_items, status, created_at
          ) VALUES (
            ${candidate.id}::uuid, ${candidate.trigger}, ${candidate.action},
            ${candidate.observedOutcome}, ${candidate.limits}, ${candidate.signalType}, 'synthetic',
            ${lists.workItemIds}::uuid[], ${sortedUnique(candidate.episodeIds)}::uuid[],
            ${candidate.fromRetry}, ${lists.positiveCount}, ${storedStatus(candidate.status)},
            ${candidate.createdAt}::timestamptz
          )
        `.execute(db);
        return ok(undefined);
      }
      const stored = candidateFromRow(row);
      if (!stored.ok) {
        return stored;
      }
      const merged: LessonCandidateV2 = {
        ...stored.value,
        workItemIds: union(stored.value.workItemIds, candidate.workItemIds),
        positiveWorkItemIds: union(stored.value.positiveWorkItemIds, candidate.positiveWorkItemIds),
        episodeIds: union(stored.value.episodeIds, candidate.episodeIds),
        fromRetry: stored.value.fromRetry || candidate.fromRetry,
        passedHeldOutEval: stored.value.passedHeldOutEval || candidate.passedHeldOutEval,
        status: mergeStatus(stored.value.status, candidate.status),
      };
      const lists = encodeLists(merged);
      await sql`
        UPDATE work.lesson_candidate
        SET work_item_ids = ${lists.workItemIds}::uuid[],
            positive_work_items = ${lists.positiveCount},
            episode_ids = ${merged.episodeIds}::uuid[],
            from_retry = ${merged.fromRetry},
            status = CASE
              WHEN status = 'offered' AND ${storedStatus(merged.status)}::text = 'candidate' THEN 'offered'
              ELSE ${storedStatus(merged.status)}::text
            END
        WHERE id = ${row.id}::uuid
      `.execute(db);
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  async listOpen(tx: Tx): Promise<Result<readonly LessonCandidateV2[]>> {
    try {
      const result = await sql<LessonRow>`
        SELECT ${LESSON_COLUMNS}
        FROM work.lesson_candidate c
        WHERE c.status IN ('candidate', 'offered')
        ORDER BY c.id
      `.execute(txOf(tx));
      return collectCandidates(result.rows);
    } catch (error) {
      return errOf(error);
    }
  }

  /**
   * Promoted candidates whose creation date starts with the period (`2026`, `2026-05` or
   * `2026-05-17`, in UTC); the table keeps no promotion time.
   */
  async listPromoted(
    tx: Tx,
    _ctx: UseCaseContext,
    period: string,
  ): Promise<Result<readonly LessonCandidateV2[]>> {
    if (!PERIOD_PATTERN.test(period)) {
      return err(appError('validation_failed', 'the digest period must be a year, month or day'));
    }
    try {
      const result = await sql<LessonRow>`
        SELECT ${LESSON_COLUMNS}
        FROM work.lesson_candidate c
        WHERE c.status = 'promoted'
          AND to_char(c.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') LIKE ${`${period}%`}
        ORDER BY c.id
      `.execute(txOf(tx));
      return collectCandidates(result.rows);
    } catch (error) {
      return errOf(error);
    }
  }

  /** Open candidates with two distinct positive work items or a passed held-out evaluation. */
  async listEligible(tx: Tx): Promise<Result<readonly LessonCandidateV2[]>> {
    try {
      const result = await sql<LessonRow>`
        SELECT ${LESSON_COLUMNS}
        FROM work.lesson_candidate c
        WHERE c.status IN ('candidate', 'offered')
          AND (c.positive_work_items >= 2 OR ${HELD_OUT_MARKER}::uuid = ANY (c.work_item_ids))
        ORDER BY c.id
      `.execute(txOf(tx));
      return collectCandidates(result.rows);
    } catch (error) {
      return errOf(error);
    }
  }

  /** Archives open candidates created before the cutoff and returns how many it archived; counts stay. */
  async archiveOlderThan(tx: Tx, cutoff: Iso8601): Promise<Result<number>> {
    try {
      const result = await sql<{ id: string }>`
        UPDATE work.lesson_candidate
        SET status = 'archived'
        WHERE status IN ('candidate', 'offered') AND created_at < ${cutoff}::timestamptz
        RETURNING id
      `.execute(txOf(tx));
      return ok(result.rows.length);
    } catch (error) {
      return errOf(error);
    }
  }
}

function collectCandidates(rows: readonly LessonRow[]): Result<readonly LessonCandidateV2[]> {
  const candidates: LessonCandidateV2[] = [];
  for (const row of rows) {
    const candidate = candidateFromRow(row);
    if (!candidate.ok) {
      return candidate;
    }
    candidates.push(candidate.value);
  }
  return ok(candidates);
}
