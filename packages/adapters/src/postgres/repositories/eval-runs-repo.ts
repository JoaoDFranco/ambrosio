// SPDX-License-Identifier: Apache-2.0
/**
 * PostgreSQL repositories of evaluation runs, their answers and the frozen acceptance files. Every
 * method takes an `EvalTx`, so it runs only inside the eval pool's unit of work.
 *
 * A run is fenced by a lease epoch kept in `params.leaseEpoch`. Starting a run writes epoch 1 and
 * reopening a halted run raises it by one; every write that belongs to a worker (answers,
 * parameter patches, the final status) states the epoch the worker holds and is refused unless the
 * run is still `running` at exactly that epoch, so a worker that lost its run can neither add to
 * nor end the run that was resumed in its place. The answers insert takes a shared lock on the run
 * row first and skips triples that are already stored, so a batch of repeats is a success that
 * inserts nothing and is never mistaken for a stale epoch.
 *
 * The gate key of a probe run (changeset, scope, acceptance version, profile and control) is
 * stored in `params` with explicit nulls, and `findOpen` matches it with a single `jsonb`
 * containment test built in the application, because an SQL null inside a containment test never
 * matches.
 */

import type {
  AcceptanceRepository,
  AnsweredRow,
  EvalAnswerRow,
  EvalRunRepository,
  EvalRunRow,
  EvalRunStartInput,
  EvalTx,
  EvalUnitOfWork,
  GateRunKey,
  MatrixRunRow,
} from '@ambrosio/app-eval';
import type { AcceptanceFileSource } from '@ambrosio/app-knowledge';
import {
  CanonicalJsonError,
  appError,
  canonicalJson,
  err,
  ok,
  sha256Hex,
  type Iso8601,
  type Result,
} from '@ambrosio/kernel';
import {
  AcceptanceFileSchema,
  EVAL_ARMS,
  EVAL_RUN_KINDS,
  EvalArmSchema,
  FailureLabelSchema,
  type AcceptanceFile,
  type EvalArm,
  type EvalRunKind,
  type FailureLabel,
} from '@ambrosio/schemas';
import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { sql } from 'kysely';

import { txOf } from '../unit-of-work.js';
import { decodeStored, errOf, isoOf } from './repository-support.js';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RUN_STATUSES = ['running', 'completed', 'failed', 'cancelled'] as const;
const FINISH_STATUSES = ['completed', 'failed', 'cancelled'] as const;
const GATE_SCOPES = ['static', 'safety', 'full'] as const;
const ANSWER_BATCH = 400;
const MATRIX_ARM: EvalArm = 'treatment';
const MATRIX_KINDS: readonly EvalRunKind[] = ['baseline', 'full'];

const AnswerRowSchema = Type.Object({
  questionId: Type.String({ pattern: UUID_PATTERN.source }),
  arm: EvalArmSchema,
  repeat: Type.Integer({ minimum: 0 }),
  correct: Type.Union([Type.Boolean(), Type.Null()]),
  failureLabel: Type.Union([FailureLabelSchema, Type.Null()]),
  judgeConfidence: Type.Union([Type.Number({ minimum: 0, maximum: 1 }), Type.Null()]),
  remoteTokens: Type.Integer({ minimum: 0 }),
  tokens: Type.Integer({ minimum: 0 }),
  answer: Type.String(),
  citations: Type.Array(Type.String()),
  manifestKeys: Type.Array(Type.String()),
  latencyMs: Type.Integer({ minimum: 0 }),
});

const GateRunKeySchema = Type.Object({
  changesetId: Type.Union([Type.String({ pattern: UUID_PATTERN.source }), Type.Null()]),
  scope: Type.Union(GATE_SCOPES.map((scope) => Type.Literal(scope))),
  acceptanceFileVersion: Type.Union([Type.Integer({ minimum: 1 }), Type.Null()]),
  profileId: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
  control: Type.Union([Type.Literal('aa'), Type.Null()]),
});

const StoredParamsSchema = Type.Record(Type.String(), Type.Unknown());

function jsonText(value: unknown, what: string): Result<string> {
  try {
    return ok(canonicalJson(value));
  } catch (error) {
    if (error instanceof CanonicalJsonError) {
      return err(appError('validation_failed', `${what} is not canonical JSON`));
    }
    throw error;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isRunKind(value: string): value is EvalRunKind {
  return (EVAL_RUN_KINDS as readonly string[]).includes(value);
}

function isRunStatus(value: string): value is EvalRunRow['status'] {
  return (RUN_STATUSES as readonly string[]).includes(value);
}

function isArm(value: string): value is EvalArm {
  return (EVAL_ARMS as readonly string[]).includes(value);
}

function checkEpoch(epoch: number): Result<void> {
  return Number.isSafeInteger(epoch) && epoch >= 1
    ? ok(undefined)
    : err(appError('validation_failed', 'a lease epoch is a whole number from 1'));
}

type RunRow = {
  id: string;
  kind: string;
  status: string;
  acceptance_file_version: number | null;
  lease_epoch: number | null;
  params: unknown;
  started_at: Date;
  finished_at: Date | null;
};

const RUN_COLUMNS = sql`
  r.id, r.kind, r.status, f.version AS acceptance_file_version,
  (r.params ->> 'leaseEpoch')::int AS lease_epoch, r.params, r.started_at, r.finished_at
`;

function runOf(row: RunRow): Result<EvalRunRow> {
  const params = decodeStored(StoredParamsSchema, row.params, 'run parameters');
  if (!params.ok) {
    return params;
  }
  if (!isRunKind(row.kind) || !isRunStatus(row.status) || row.lease_epoch === null) {
    return err(appError('schema_mismatch', 'stored run does not match its schema'));
  }
  return ok({
    id: row.id,
    kind: row.kind,
    status: row.status,
    acceptanceFileVersion: row.acceptance_file_version,
    leaseEpoch: row.lease_epoch,
    params: params.value,
    startedAt: isoOf(row.started_at),
    finishedAt: row.finished_at === null ? null : isoOf(row.finished_at),
  });
}

function keyJsonOf(key: GateRunKey | null): Result<string> {
  if (key === null) {
    return ok('{}');
  }
  if (!Value.Check(GateRunKeySchema, key)) {
    return err(appError('validation_failed', 'the gate run key does not match its schema'));
  }
  return jsonText(
    {
      changesetId: key.changesetId,
      scope: key.scope,
      acceptanceFileVersion: key.acceptanceFileVersion,
      profileId: key.profileId,
      control: key.control,
    },
    'the gate run key',
  );
}

function decodeFailureLabel(value: string | null): Result<FailureLabel | null> {
  if (value === null) {
    return ok(null);
  }
  return Value.Check(FailureLabelSchema, value)
    ? ok(value)
    : err(appError('schema_mismatch', 'stored failure label does not match its schema'));
}

function answerProblem(answer: EvalAnswerRow): string | null {
  if (!Value.Check(AnswerRowSchema, answer)) {
    const first = [...Value.Errors(AnswerRowSchema, answer)][0];
    return first === undefined ? 'answer row' : `answer row ${first.path}`;
  }
  return null;
}

export class PgEvalRunRepository implements EvalRunRepository {
  async start(tx: EvalTx, input: EvalRunStartInput): Promise<Result<EvalRunRow>> {
    if (!isRunKind(input.kind)) {
      return err(appError('validation_failed', 'unknown run kind'));
    }
    if (!isPlainObject(input.params)) {
      return err(appError('validation_failed', 'run parameters must be an object'));
    }
    if (input.key !== null && input.key.acceptanceFileVersion !== input.acceptanceFileVersion) {
      return err(
        appError('validation_failed', 'the gate run key and the run name different versions'),
      );
    }
    if (
      input.acceptanceFileVersion === null &&
      input.key !== null &&
      input.key.scope !== 'static'
    ) {
      return err(
        appError('validation_failed', 'only a static run may start without an acceptance file'),
      );
    }
    const key = keyJsonOf(input.key);
    if (!key.ok) {
      return key;
    }
    const params = jsonText(input.params, 'run parameters');
    if (!params.ok) {
      return params;
    }
    try {
      const db = txOf(tx);
      let fileId: string | null = null;
      if (input.acceptanceFileVersion !== null) {
        const file = await sql<{ id: string }>`
          SELECT id FROM eval.acceptance_file WHERE version = ${input.acceptanceFileVersion}::int
        `.execute(db);
        fileId = file.rows[0]?.id ?? null;
        if (fileId === null) {
          return err(
            appError('not_found', 'acceptance file not found', {
              version: input.acceptanceFileVersion,
            }),
          );
        }
      }
      const result = await sql<RunRow>`
        WITH inserted AS (
          INSERT INTO eval.run (kind, acceptance_file_id, params)
          VALUES (
            ${input.kind}, ${fileId}::uuid,
            ${params.value}::jsonb || jsonb_build_object('leaseEpoch', 1) || ${key.value}::jsonb
          )
          RETURNING *
        )
        SELECT ${RUN_COLUMNS}
        FROM inserted r
        LEFT JOIN eval.acceptance_file f ON f.id = r.acceptance_file_id
      `.execute(db);
      const row = result.rows[0];
      return row === undefined
        ? err(appError('external_failed', 'the run insert returned no row'))
        : runOf(row);
    } catch (error) {
      return errOf(error);
    }
  }

  async recordAnswers(
    tx: EvalTx,
    runId: string,
    epoch: number,
    answers: readonly EvalAnswerRow[],
  ): Promise<Result<{ inserted: number }>> {
    const checkedEpoch = checkEpoch(epoch);
    if (!checkedEpoch.ok) {
      return checkedEpoch;
    }
    for (const answer of answers) {
      const problem = answerProblem(answer);
      if (problem !== null) {
        return err(appError('validation_failed', `${problem} does not match its schema`));
      }
    }
    if (!UUID_PATTERN.test(runId)) {
      return err(appError('not_found', 'eval run not found', { runId }));
    }
    try {
      const db = txOf(tx);
      const held = await this.holdsEpoch(tx, runId, epoch);
      if (!held.ok) {
        return held;
      }
      let inserted = 0;
      for (let from = 0; from < answers.length; from += ANSWER_BATCH) {
        const rows = [];
        for (const answer of answers.slice(from, from + ANSWER_BATCH)) {
          const citations = jsonText(answer.citations, 'citations');
          if (!citations.ok) {
            return citations;
          }
          const manifestKeys = [...answer.manifestKeys];
          rows.push(sql`(
            ${runId}::uuid, ${answer.questionId}::uuid, ${answer.arm}, ${answer.repeat}::int,
            ${answer.judgeConfidence}::real, ${answer.answer}, ${citations.value}::jsonb,
            ${manifestKeys}::text[], ${answer.correct}::boolean, ${answer.failureLabel},
            ${answer.tokens}::int, ${answer.remoteTokens}::int, ${answer.latencyMs}::int
          )`);
        }
        const written = await sql<{ written: number }>`
          INSERT INTO eval.answer (
            run_id, question_id, arm, repeat, judge_confidence, answer, citations, manifest_keys,
            correct, failure_label, tokens, remote_tokens, latency_ms
          ) VALUES ${sql.join(rows)}
          ON CONFLICT (run_id, question_id, arm, repeat) DO NOTHING
          RETURNING 1 AS written
        `.execute(db);
        inserted += written.rows.length;
      }
      return ok({ inserted });
    } catch (error) {
      return errOf(error);
    }
  }

  async updateParams(
    tx: EvalTx,
    runId: string,
    epoch: number,
    patch: Readonly<Record<string, unknown>>,
  ): Promise<Result<void>> {
    const checkedEpoch = checkEpoch(epoch);
    if (!checkedEpoch.ok) {
      return checkedEpoch;
    }
    if (!isPlainObject(patch) || 'leaseEpoch' in patch) {
      return err(
        appError('validation_failed', 'a parameter patch is an object that leaves the epoch alone'),
      );
    }
    const text = jsonText(patch, 'the parameter patch');
    if (!text.ok) {
      return text;
    }
    if (!UUID_PATTERN.test(runId)) {
      return err(appError('not_found', 'eval run not found', { runId }));
    }
    try {
      const written = await sql<{ id: string }>`
        UPDATE eval.run
        SET params = params || ${text.value}::jsonb
        WHERE id = ${runId}::uuid
          AND status = 'running'
          AND (params ->> 'leaseEpoch')::int = ${epoch}::int
        RETURNING id
      `.execute(txOf(tx));
      return written.rows.length > 0 ? ok(undefined) : await this.refusal(tx, runId, epoch);
    } catch (error) {
      return errOf(error);
    }
  }

  async finish(
    tx: EvalTx,
    runId: string,
    epoch: number,
    outcome: { status: 'completed' | 'failed' | 'cancelled'; error?: string },
  ): Promise<Result<void>> {
    const checkedEpoch = checkEpoch(epoch);
    if (!checkedEpoch.ok) {
      return checkedEpoch;
    }
    if (!(FINISH_STATUSES as readonly string[]).includes(outcome.status)) {
      return err(appError('validation_failed', 'a run ends as completed, failed or cancelled'));
    }
    if (!UUID_PATTERN.test(runId)) {
      return err(appError('not_found', 'eval run not found', { runId }));
    }
    const errorPatch = jsonText(
      outcome.error === undefined ? {} : { error: outcome.error },
      'the run error',
    );
    if (!errorPatch.ok) {
      return errorPatch;
    }
    try {
      const written = await sql<{ id: string }>`
        UPDATE eval.run
        SET status = ${outcome.status},
            finished_at = now(),
            params = params || ${errorPatch.value}::jsonb
        WHERE id = ${runId}::uuid
          AND status = 'running'
          AND (params ->> 'leaseEpoch')::int = ${epoch}::int
        RETURNING id
      `.execute(txOf(tx));
      return written.rows.length > 0 ? ok(undefined) : await this.refusal(tx, runId, epoch);
    } catch (error) {
      return errOf(error);
    }
  }

  async findOpen(tx: EvalTx, key: GateRunKey): Promise<Result<EvalRunRow | null>> {
    const keyText = keyJsonOf(key);
    if (!keyText.ok) {
      return keyText;
    }
    try {
      const result = await sql<RunRow>`
        SELECT ${RUN_COLUMNS}
        FROM eval.run r
        LEFT JOIN eval.acceptance_file f ON f.id = r.acceptance_file_id
        WHERE r.kind = 'probe'
          AND r.status IN ('running', 'cancelled', 'failed')
          AND r.params @> ${keyText.value}::jsonb
        ORDER BY r.started_at DESC, r.id DESC
        LIMIT 1
      `.execute(txOf(tx));
      const row = result.rows[0];
      return row === undefined ? ok(null) : runOf(row);
    } catch (error) {
      return errOf(error);
    }
  }

  async reopen(tx: EvalTx, runId: string): Promise<Result<{ epoch: number }>> {
    if (!UUID_PATTERN.test(runId)) {
      return err(appError('not_found', 'eval run not found', { runId }));
    }
    try {
      const db = txOf(tx);
      const reopened = await sql<{ epoch: number }>`
        UPDATE eval.run
        SET status = 'running',
            finished_at = NULL,
            params = jsonb_set(
              params, '{leaseEpoch}',
              to_jsonb(coalesce((params ->> 'leaseEpoch')::int, 0) + 1)
            )
        WHERE id = ${runId}::uuid AND status IN ('running', 'cancelled', 'failed')
        RETURNING (params ->> 'leaseEpoch')::int AS epoch
      `.execute(db);
      const row = reopened.rows[0];
      if (row !== undefined) {
        return ok({ epoch: row.epoch });
      }
      const present = await sql<{ id: string }>`
        SELECT id FROM eval.run WHERE id = ${runId}::uuid
      `.execute(db);
      return present.rows.length === 0
        ? err(appError('not_found', 'eval run not found', { runId }))
        : err(appError('conflict', 'a completed run cannot be reopened', { runId }));
    } catch (error) {
      return errOf(error);
    }
  }

  async answeredKeys(tx: EvalTx, runId: string): Promise<Result<readonly AnsweredRow[]>> {
    if (!UUID_PATTERN.test(runId)) {
      return ok([]);
    }
    try {
      const result = await sql<{
        question_id: string;
        arm: string;
        repeat: number;
        correct: boolean | null;
        failure_label: string | null;
        judge_confidence: number | null;
        remote_tokens: number;
        tokens: number;
      }>`
        SELECT question_id, arm, repeat, correct, failure_label, judge_confidence, remote_tokens,
               coalesce(tokens, 0)::int AS tokens
        FROM eval.answer
        WHERE run_id = ${runId}::uuid
        ORDER BY question_id, arm, repeat
      `.execute(txOf(tx));
      const rows: AnsweredRow[] = [];
      for (const row of result.rows) {
        const failureLabel = decodeFailureLabel(row.failure_label);
        if (!isArm(row.arm) || !failureLabel.ok) {
          return err(appError('schema_mismatch', 'stored answer does not match its schema'));
        }
        rows.push({
          questionId: row.question_id,
          arm: row.arm,
          repeat: row.repeat,
          correct: row.correct,
          failureLabel: failureLabel.value,
          judgeConfidence: row.judge_confidence,
          remoteTokens: row.remote_tokens,
          tokens: row.tokens,
        });
      }
      return ok(rows);
    } catch (error) {
      return errOf(error);
    }
  }

  async remoteTokensSince(tx: EvalTx, since: Iso8601): Promise<Result<number>> {
    if (Number.isNaN(Date.parse(since))) {
      return err(appError('validation_failed', 'the cutoff must be a timestamp'));
    }
    try {
      const result = await sql<{ total: string }>`
        SELECT coalesce(sum(a.remote_tokens), 0)::bigint::text AS total
        FROM eval.answer a
        JOIN eval.run r ON r.id = a.run_id
        WHERE r.kind = 'probe' AND a.paid_at >= ${since}::timestamptz
      `.execute(txOf(tx));
      const total = Number(result.rows[0]?.total ?? '0');
      return Number.isSafeInteger(total)
        ? ok(total)
        : err(appError('schema_mismatch', 'the token total is not a safe integer'));
    } catch (error) {
      return errOf(error);
    }
  }

  /**
   * One row per completed baseline or full run, oldest first. A question is 1 when every scored
   * treatment answer the run holds for it is correct and 0 otherwise; a question the run did not
   * score is absent from its row. Only confirmed questions count.
   */
  async matrixRows(tx: EvalTx, limit: number): Promise<Result<readonly MatrixRunRow[]>> {
    if (!Number.isSafeInteger(limit) || limit < 1) {
      return err(appError('validation_failed', 'limit must be a positive whole number'));
    }
    try {
      const db = txOf(tx);
      const kinds = [...MATRIX_KINDS];
      const runs = await sql<{ id: string }>`
        SELECT id
        FROM (
          SELECT id, started_at
          FROM eval.run
          WHERE status = 'completed' AND kind = ANY (${kinds}::text[])
          ORDER BY started_at DESC, id DESC
          LIMIT ${limit}::int
        ) newest
        ORDER BY started_at, id
      `.execute(db);
      if (runs.rows.length === 0) {
        return ok([]);
      }
      const runIds = runs.rows.map((row) => row.id);
      const scored = await sql<{ run_id: string; question_id: string; correct: boolean }>`
        SELECT a.run_id, a.question_id, bool_and(a.correct) AS correct
        FROM eval.answer a
        JOIN eval.golden_question q ON q.id = a.question_id AND q.status = 'confirmed'
        WHERE a.run_id = ANY (${runIds}::uuid[])
          AND a.arm = ${MATRIX_ARM}
          AND a.correct IS NOT NULL
        GROUP BY a.run_id, a.question_id
      `.execute(db);
      const rows = new Map<string, Record<string, 0 | 1>>(runIds.map((id) => [id, {}]));
      for (const entry of scored.rows) {
        const row = rows.get(entry.run_id);
        if (row !== undefined) {
          row[entry.question_id] = entry.correct ? 1 : 0;
        }
      }
      return ok(runIds.map((runId) => ({ runId, row: rows.get(runId) ?? {} })));
    } catch (error) {
      return errOf(error);
    }
  }

  /**
   * Takes a shared lock on the run row when the run is `running` at the epoch, which keeps the run
   * from being reopened or finished while the caller's insert is in flight.
   */
  private async holdsEpoch(tx: EvalTx, runId: string, epoch: number): Promise<Result<void>> {
    const db = txOf(tx);
    const held = await sql<{ held: number }>`
      SELECT 1 AS held
      FROM eval.run
      WHERE id = ${runId}::uuid
        AND status = 'running'
        AND (params ->> 'leaseEpoch')::int = ${epoch}::int
      FOR SHARE
    `.execute(db);
    return held.rows.length > 0 ? ok(undefined) : this.refusal(tx, runId, epoch);
  }

  private async refusal(tx: EvalTx, runId: string, epoch: number): Promise<Result<never>> {
    const present = await sql<{ id: string }>`
      SELECT id FROM eval.run WHERE id = ${runId}::uuid
    `.execute(txOf(tx));
    return present.rows.length === 0
      ? err(appError('not_found', 'eval run not found', { runId }))
      : err(appError('conflict', 'stale_epoch', { runId, epoch }));
  }
}

type AcceptanceRow = { version: number; content: unknown; content_sha256: string };

function acceptanceOf(row: AcceptanceRow): Result<AcceptanceFile> {
  const file = decodeStored(AcceptanceFileSchema, row.content, 'acceptance file');
  if (!file.ok) {
    return file;
  }
  return file.value.version === row.version
    ? ok(file.value)
    : err(appError('schema_mismatch', 'stored acceptance file names another version'));
}

export class PgAcceptanceRepository implements AcceptanceRepository {
  async get(tx: EvalTx, version: number): Promise<Result<AcceptanceFile | null>> {
    if (!Number.isSafeInteger(version) || version < 1) {
      return ok(null);
    }
    try {
      const result = await sql<AcceptanceRow>`
        SELECT version, content, content_sha256
        FROM eval.acceptance_file
        WHERE version = ${version}::int
      `.execute(txOf(tx));
      const row = result.rows[0];
      return row === undefined ? ok(null) : acceptanceOf(row);
    } catch (error) {
      return errOf(error);
    }
  }

  async current(tx: EvalTx): Promise<Result<AcceptanceFile | null>> {
    const row = await this.newest(tx);
    if (!row.ok) {
      return row;
    }
    return row.value === null ? ok(null) : acceptanceOf(row.value);
  }

  /** The newest version and the hash stored with it, for callers that pin a version. */
  async currentVersion(
    tx: EvalTx,
  ): Promise<Result<{ readonly version: number; readonly sha256: string } | null>> {
    const row = await this.newest(tx);
    if (!row.ok) {
      return row;
    }
    return ok(
      row.value === null ? null : { version: row.value.version, sha256: row.value.content_sha256 },
    );
  }

  /** Writes the file as the next version; a version that is not the successor of the newest is a conflict. */
  async insert(tx: EvalTx, file: AcceptanceFile): Promise<Result<void>> {
    if (!Value.Check(AcceptanceFileSchema, file)) {
      return err(appError('validation_failed', 'acceptance file does not match its schema'));
    }
    const content = jsonText(file, 'the acceptance file');
    if (!content.ok) {
      return content;
    }
    try {
      const db = txOf(tx);
      const newest = await sql<{ version: number | null }>`
        SELECT max(version)::int AS version FROM eval.acceptance_file
      `.execute(db);
      const expected = (newest.rows[0]?.version ?? 0) + 1;
      if (file.version !== expected) {
        return err(
          appError('conflict', 'an acceptance file is written as the next version', {
            version: file.version,
            expected,
          }),
        );
      }
      await sql`
        INSERT INTO eval.acceptance_file (version, content, content_sha256)
        VALUES (${file.version}::int, ${content.value}::jsonb, ${sha256Hex(content.value)})
      `.execute(db);
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  private async newest(tx: EvalTx): Promise<Result<AcceptanceRow | null>> {
    try {
      const result = await sql<AcceptanceRow>`
        SELECT version, content, content_sha256
        FROM eval.acceptance_file
        ORDER BY version DESC
        LIMIT 1
      `.execute(txOf(tx));
      return ok(result.rows[0] ?? null);
    } catch (error) {
      return errOf(error);
    }
  }
}

/**
 * The transaction-free view of the newest acceptance file that changeset staging needs. It opens
 * its own eval transaction, so it must not be called from inside another one.
 */
export class PgAcceptanceFileSource implements AcceptanceFileSource {
  private readonly uow: EvalUnitOfWork;
  private readonly acceptance: PgAcceptanceRepository;

  constructor(uow: EvalUnitOfWork, acceptance: PgAcceptanceRepository) {
    this.uow = uow;
    this.acceptance = acceptance;
  }

  async current(): Promise<Result<{ readonly version: number; readonly sha256: string } | null>> {
    try {
      return await this.uow.run((tx) => this.acceptance.currentVersion(tx));
    } catch (error) {
      return errOf(error);
    }
  }
}
