// SPDX-License-Identifier: Apache-2.0
/**
 * PostgreSQL repository of golden questions, the frozen evaluation set. Every method takes an
 * `EvalTx`, so it can only run inside the eval pool's unit of work. Gold evidence is stored as
 * span hashes and locators and never as prose: the whole question is validated against its schema
 * on the way in and on the way out, so a stored row that carries extra text fails as a mismatch
 * instead of reaching a prompt.
 *
 * An update is a compare-and-set on `updated_at`. The new value is the clock reading, raised to
 * one millisecond past the stored value when the clock has not moved on, so every successful
 * update changes the token a stale copy holds. Both sides of the comparison are truncated to
 * milliseconds because the token travels through a JavaScript date.
 */

import type { EvalTx, GoldenQuestionFilter, GoldenQuestionRepository } from '@ambrosio/app-eval';
import {
  appError,
  canonicalJson,
  err,
  ok,
  toIso,
  type Clock,
  type Iso8601,
  type Result,
} from '@ambrosio/kernel';
import { GoldenQuestionSchema, type GoldenQuestion } from '@ambrosio/schemas';
import { Value } from '@sinclair/typebox/value';
import { sql, type RawBuilder } from 'kysely';

import { txOf } from '../unit-of-work.js';
import { decodeStored, errOf, isoOf } from './repository-support.js';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type GoldenRow = {
  id: string;
  stratum: string;
  scope: string;
  as_of: Date;
  split: string;
  origin: string;
  probe_kind: string | null;
  question: string;
  gold_unit_keys: string[];
  gold_evidence: unknown;
  canary: string;
  status: string;
  work_item_id: string | null;
  source_proposal_id: string | null;
  updated_at: Date;
};

const COLUMNS = sql.raw(
  'id, stratum, scope, as_of, split, origin, probe_kind, question, gold_unit_keys, gold_evidence, canary, status, work_item_id, source_proposal_id, updated_at',
);

function questionOf(row: GoldenRow): Result<GoldenQuestion> {
  const candidate: Record<string, unknown> = {
    id: row.id,
    stratum: row.stratum,
    scope: row.scope,
    asOf: isoOf(row.as_of),
    split: row.split,
    origin: row.origin,
    question: row.question,
    goldUnitKeys: row.gold_unit_keys,
    goldEvidence: row.gold_evidence,
    canary: row.canary,
    status: row.status,
    updatedAt: isoOf(row.updated_at),
  };
  if (row.probe_kind !== null) {
    candidate['probeKind'] = row.probe_kind;
  }
  if (row.work_item_id !== null) {
    candidate['workItemId'] = row.work_item_id;
  }
  if (row.source_proposal_id !== null) {
    candidate['sourceProposalId'] = row.source_proposal_id;
  }
  return decodeStored(GoldenQuestionSchema, candidate, 'golden question');
}

function questionsOf(rows: readonly GoldenRow[]): Result<readonly GoldenQuestion[]> {
  const questions: GoldenQuestion[] = [];
  for (const row of rows) {
    const question = questionOf(row);
    if (!question.ok) {
      return question;
    }
    questions.push(question.value);
  }
  return ok(questions);
}

function checkQuestion(q: GoldenQuestion): Result<void> {
  if (Value.Check(GoldenQuestionSchema, q)) {
    return ok(undefined);
  }
  const first = [...Value.Errors(GoldenQuestionSchema, q)][0];
  return err(
    appError('validation_failed', 'golden question does not match its schema', {
      path: first?.path ?? '',
    }),
  );
}

/** Instant text safe to bind as `timestamptz`; a question's `updatedAt` is validated before use. */
function instantOf(value: Iso8601): Result<string> {
  return Number.isNaN(Date.parse(value))
    ? err(appError('validation_failed', 'updatedAt must be a timestamp'))
    : ok(value);
}

export class PgGoldenQuestionRepository implements GoldenQuestionRepository {
  private readonly clock: Clock;

  constructor(clock: Clock) {
    this.clock = clock;
  }

  async insert(tx: EvalTx, q: GoldenQuestion): Promise<Result<void>> {
    const checked = checkQuestion(q);
    if (!checked.ok) {
      return checked;
    }
    const updatedAt = instantOf(q.updatedAt);
    if (!updatedAt.ok) {
      return updatedAt;
    }
    try {
      const keys = [...q.goldUnitKeys];
      await sql`
        INSERT INTO eval.golden_question (
          id, stratum, scope, as_of, split, origin, probe_kind, question, gold_unit_keys,
          gold_evidence, canary, status, work_item_id, source_proposal_id, updated_at
        ) VALUES (
          ${q.id}::uuid, ${q.stratum}, ${q.scope}, ${q.asOf}::timestamptz, ${q.split}, ${q.origin},
          ${q.probeKind ?? null}, ${q.question}, ${keys}::text[],
          ${canonicalJson(q.goldEvidence)}::jsonb, ${q.canary}, ${q.status},
          ${q.workItemId ?? null}::uuid, ${q.sourceProposalId ?? null}::uuid,
          ${updatedAt.value}::timestamptz
        )
      `.execute(txOf(tx));
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  async update(tx: EvalTx, q: GoldenQuestion): Promise<Result<void>> {
    const checked = checkQuestion(q);
    if (!checked.ok) {
      return checked;
    }
    const token = instantOf(q.updatedAt);
    if (!token.ok) {
      return token;
    }
    try {
      const db = txOf(tx);
      const keys = [...q.goldUnitKeys];
      const written = await sql<{ id: string }>`
        UPDATE eval.golden_question
        SET stratum = ${q.stratum},
            scope = ${q.scope},
            as_of = ${q.asOf}::timestamptz,
            split = ${q.split},
            origin = ${q.origin},
            probe_kind = ${q.probeKind ?? null},
            question = ${q.question},
            gold_unit_keys = ${keys}::text[],
            gold_evidence = ${canonicalJson(q.goldEvidence)}::jsonb,
            canary = ${q.canary},
            status = ${q.status},
            work_item_id = ${q.workItemId ?? null}::uuid,
            source_proposal_id = ${q.sourceProposalId ?? null}::uuid,
            updated_at = greatest(
              ${toIso(this.clock.now())}::timestamptz,
              date_trunc('milliseconds', updated_at) + interval '1 millisecond'
            )
        WHERE id = ${q.id}::uuid
          AND date_trunc('milliseconds', updated_at) = date_trunc('milliseconds', ${token.value}::timestamptz)
        RETURNING id
      `.execute(db);
      if (written.rows.length > 0) {
        return ok(undefined);
      }
      const present = await sql<{ id: string }>`
        SELECT id FROM eval.golden_question WHERE id = ${q.id}::uuid
      `.execute(db);
      return present.rows.length === 0
        ? err(appError('not_found', 'golden question not found', { id: q.id }))
        : err(appError('conflict', 'golden question changed since it was read', { id: q.id }));
    } catch (error) {
      return errOf(error);
    }
  }

  async get(tx: EvalTx, id: string): Promise<Result<GoldenQuestion | null>> {
    if (!UUID_PATTERN.test(id)) {
      return ok(null);
    }
    try {
      const result = await sql<GoldenRow>`
        SELECT ${COLUMNS} FROM eval.golden_question WHERE id = ${id}::uuid
      `.execute(txOf(tx));
      const row = result.rows[0];
      if (row === undefined) {
        return ok(null);
      }
      return questionOf(row);
    } catch (error) {
      return errOf(error);
    }
  }

  async list(tx: EvalTx, filter: GoldenQuestionFilter): Promise<Result<readonly GoldenQuestion[]>> {
    const conditions: RawBuilder<unknown>[] = [sql`TRUE`];
    if (filter.status !== undefined) {
      conditions.push(sql`status = ${filter.status}`);
    }
    if (filter.stratum !== undefined) {
      conditions.push(sql`stratum = ${filter.stratum}`);
    }
    if (filter.split !== undefined) {
      conditions.push(sql`split = ${filter.split}`);
    }
    if (filter.origin !== undefined) {
      conditions.push(sql`origin = ${filter.origin}`);
    }
    try {
      const result = await sql<GoldenRow>`
        SELECT ${COLUMNS}
        FROM eval.golden_question
        WHERE ${sql.join(conditions, sql` AND `)}
        ORDER BY created_at, id
      `.execute(txOf(tx));
      return questionsOf(result.rows);
    } catch (error) {
      return errOf(error);
    }
  }

  async getConfirmed(
    tx: EvalTx,
    ids: readonly string[],
  ): Promise<Result<readonly GoldenQuestion[]>> {
    const wanted = [
      ...new Set(ids.filter((id) => UUID_PATTERN.test(id)).map((id) => id.toLowerCase())),
    ];
    if (wanted.length === 0) {
      return ok([]);
    }
    try {
      const result = await sql<GoldenRow>`
        SELECT ${COLUMNS}
        FROM eval.golden_question
        WHERE id = ANY (${wanted}::uuid[]) AND status = 'confirmed'
      `.execute(txOf(tx));
      const questions = questionsOf(result.rows);
      if (!questions.ok) {
        return questions;
      }
      const byId = new Map(questions.value.map((question) => [question.id, question]));
      return ok(
        wanted.flatMap((id) => {
          const question = byId.get(id);
          return question === undefined ? [] : [question];
        }),
      );
    } catch (error) {
      return errOf(error);
    }
  }
}
