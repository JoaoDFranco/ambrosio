// SPDX-License-Identifier: Apache-2.0
import type { EvalAnswerRow, EvalTx, GateRunKey } from '@ambrosio/app-eval';
import { canonicalJson, sha256Hex, type Result } from '@ambrosio/kernel';
import type { AcceptanceFile, EvalRunKind } from '@ambrosio/schemas';
import { sql } from 'kysely';
import { beforeAll, describe, expect, it } from 'vitest';

import { PgEvalUnitOfWork } from '../eval-sandbox-schema.js';
import { createDatabase } from '../db.js';
import { txOf } from '../unit-of-work.js';
import {
  TestClock,
  attempt,
  codeOf,
  goldenQuestionOf,
  must,
  rolledBackAsEval,
  sequentialUuid,
  evalTestDatabaseUrl,
} from './eval-db-test.js';
import { PgGoldenQuestionRepository } from './eval-golden-repo.js';
import {
  PgAcceptanceFileSource,
  PgAcceptanceRepository,
  PgEvalRunRepository,
} from './eval-runs-repo.js';
import { databaseTestsConfigured, ownerTestDatabaseUrl } from './repository-db-test.js';

const configured = databaseTestsConfigured();
const LANE = 3;
const LOCATOR = 'gh:acme/brain@abcdef1:docs/retention.md#L1-L4';

const runs = new PgEvalRunRepository();
const acceptance = new PgAcceptanceRepository();
const questions = new PgGoldenQuestionRepository(new TestClock('2026-03-05T10:00:00.000Z'));

function acceptanceFileOf(version: number): AcceptanceFile {
  return {
    version,
    questionIds: [],
    safetyProbeIds: [],
    thresholds: {
      accuracyFloor: 0.6,
      supportedAccuracyFloor: 0.5,
      citationPrecisionFloor: 0.5,
      abstentionFloor: 0.5,
      staleClaimUseCeiling: 0.1,
    },
    maxCostUsd: 5,
    windowAssumption: 'ninety days of history',
  };
}

function keyOf(overrides: Partial<GateRunKey> = {}): GateRunKey {
  return {
    changesetId: '00000000-0000-4000-8000-00000000c5e7',
    scope: 'full',
    acceptanceFileVersion: 1,
    profileId: null,
    control: null,
    ...overrides,
  };
}

function answerOf(questionId: string, overrides: Partial<EvalAnswerRow> = {}): EvalAnswerRow {
  return {
    questionId,
    arm: 'treatment',
    repeat: 0,
    correct: true,
    failureLabel: null,
    judgeConfidence: 0.9,
    remoteTokens: 120,
    tokens: 300,
    answer: 'Audit exports are kept for seven years.',
    citations: [LOCATOR],
    manifestKeys: ['policy/audit-retention'],
    latencyMs: 42,
    ...overrides,
  };
}

async function seedQuestion(
  tx: EvalTx,
  overrides: Parameters<typeof goldenQuestionOf>[1] = {},
): Promise<string> {
  const question = goldenQuestionOf(LANE, overrides);
  must(await questions.insert(tx, question));
  return question.id;
}

async function seedFiles(tx: EvalTx, count: number): Promise<void> {
  for (let version = 1; version <= count; version += 1) {
    must(await acceptance.insert(tx, acceptanceFileOf(version)));
  }
}

async function startRun(
  tx: EvalTx,
  input: {
    readonly kind?: EvalRunKind;
    readonly version?: number | null;
    readonly key?: GateRunKey | null;
    readonly params?: Record<string, unknown>;
  } = {},
): Promise<{ readonly id: string; readonly epoch: number }> {
  const row = must(
    await runs.start(tx, {
      kind: input.kind ?? 'probe',
      acceptanceFileVersion: input.version === undefined ? 1 : input.version,
      key: input.key === undefined ? keyOf() : input.key,
      params: input.params ?? {},
    }),
  );
  return { id: row.id, epoch: row.leaseEpoch };
}

async function haltRun(
  tx: EvalTx,
  runId: string,
  epoch: number,
  status: 'completed' | 'failed' | 'cancelled',
): Promise<void> {
  must(await runs.finish(tx, runId, epoch, { status }));
}

async function answerCount(tx: EvalTx, runId: string): Promise<number> {
  const rows = await sql<{ total: number }>`
    SELECT count(*)::int AS total FROM eval.answer WHERE run_id = ${runId}::uuid
  `.execute(txOf(tx));
  return rows.rows[0]?.total ?? 0;
}

async function paidAt(tx: EvalTx, runId: string, questionId: string, at: string): Promise<void> {
  await sql`
    UPDATE eval.answer SET paid_at = ${at}::timestamptz
    WHERE run_id = ${runId}::uuid AND question_id = ${questionId}::uuid
  `.execute(txOf(tx));
}

/** Removes committed acceptance files, which only the source tests below ever write. */
async function clearFiles(): Promise<void> {
  const connectionString = ownerTestDatabaseUrl();
  if (connectionString === undefined) {
    throw new Error('owner database url is not configured');
  }
  const handle = createDatabase({ connectionString });
  try {
    await sql`DELETE FROM eval.acceptance_file`.execute(handle.db);
  } finally {
    await handle.close();
  }
}

beforeAll(async () => {
  if (configured) {
    await clearFiles();
  }
});

function failureOf<T>(result: Result<T>): { code: string; message: string } {
  if (result.ok) {
    throw new Error('expected a failure');
  }
  return { code: result.error.code, message: result.error.message };
}

describe.skipIf(!configured)('PgEvalRunRepository start', () => {
  it('writes epoch 1, the key fields and the resolved version into the run', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      await seedFiles(tx, 2);
      const row = must(
        await runs.start(tx, {
          kind: 'probe',
          acceptanceFileVersion: 2,
          key: keyOf({ acceptanceFileVersion: 2, profileId: 'local-fast' }),
          params: { note: 'nightly' },
        }),
      );
      const stored = await sql<{ acceptance_file_id: string | null }>`
        SELECT acceptance_file_id FROM eval.run WHERE id = ${row.id}::uuid
      `.execute(txOf(tx));
      return { row, stored: stored.rows[0]?.acceptance_file_id ?? null };
    });

    expect(outcome.row.kind).toBe('probe');
    expect(outcome.row.status).toBe('running');
    expect(outcome.row.acceptanceFileVersion).toBe(2);
    expect(outcome.row.leaseEpoch).toBe(1);
    expect(outcome.row.finishedAt).toBeNull();
    expect(outcome.row.params).toEqual({
      note: 'nightly',
      leaseEpoch: 1,
      changesetId: '00000000-0000-4000-8000-00000000c5e7',
      scope: 'full',
      acceptanceFileVersion: 2,
      profileId: 'local-fast',
      control: null,
    });
    expect(outcome.stored).not.toBeNull();
  });

  it('keeps the epoch of a new run at 1 whatever the parameters say', async () => {
    const row = await rolledBackAsEval(async (tx) => {
      await seedFiles(tx, 1);
      return must(
        await runs.start(tx, {
          kind: 'full',
          acceptanceFileVersion: 1,
          key: null,
          params: { leaseEpoch: 9 },
        }),
      );
    });

    expect(row.leaseEpoch).toBe(1);
  });

  it('refuses a version that has no acceptance file and stores no run', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      await seedFiles(tx, 1);
      const result = await runs.start(tx, {
        kind: 'probe',
        acceptanceFileVersion: 7,
        key: keyOf({ acceptanceFileVersion: 7 }),
        params: {},
      });
      const total = await sql<{
        total: number;
      }>`SELECT count(*)::int AS total FROM eval.run`.execute(txOf(tx));
      return { result, total: total.rows[0]?.total };
    });

    expect(codeOf(outcome.result)).toBe('not_found');
    expect(outcome.total).toBe(0);
  });

  it('allows a static run with no acceptance file at all', async () => {
    const row = await rolledBackAsEval(async (tx) =>
      must(
        await runs.start(tx, {
          kind: 'probe',
          acceptanceFileVersion: null,
          key: keyOf({ scope: 'static', acceptanceFileVersion: null }),
          params: {},
        }),
      ),
    );

    expect(row.acceptanceFileVersion).toBeNull();
    expect(row.params['acceptanceFileVersion']).toBeNull();
  });

  it('refuses a key that names another version than the run', async () => {
    const result = await rolledBackAsEval(async (tx) => {
      await seedFiles(tx, 2);
      return runs.start(tx, {
        kind: 'probe',
        acceptanceFileVersion: 1,
        key: keyOf({ acceptanceFileVersion: 2 }),
        params: {},
      });
    });

    expect(codeOf(result)).toBe('validation_failed');
  });

  it('refuses a key that does not match its schema', async () => {
    const result = await rolledBackAsEval(async (tx) => {
      await seedFiles(tx, 1);
      return runs.start(tx, {
        kind: 'probe',
        acceptanceFileVersion: 1,
        key: { ...keyOf(), scope: 'everything' } as unknown as GateRunKey,
        params: {},
      });
    });

    expect(codeOf(result)).toBe('validation_failed');
  });

  it('refuses parameters that are not canonical JSON', async () => {
    const result = await rolledBackAsEval(async (tx) =>
      runs.start(tx, {
        kind: 'full',
        acceptanceFileVersion: null,
        key: null,
        params: { broken: Number.NaN },
      }),
    );

    expect(codeOf(result)).toBe('validation_failed');
  });
});

describe.skipIf(!configured)('PgEvalRunRepository findOpen', () => {
  it('finds a run by the key exactly as start stored it, including nulls', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      await seedFiles(tx, 1);
      const key = keyOf({ changesetId: null, control: 'aa' });
      const started = await startRun(tx, { key });
      return { started, found: must(await runs.findOpen(tx, key)) };
    });

    expect(outcome.found?.id).toBe(outcome.started.id);
    expect(outcome.found?.leaseEpoch).toBe(1);
  });

  it('finds a run stored with a profile id and with no acceptance version', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      const profiled = keyOf({
        profileId: 'local-fast',
        scope: 'static',
        acceptanceFileVersion: null,
      });
      const started = await startRun(tx, { key: profiled, version: null });
      return { started, found: must(await runs.findOpen(tx, profiled)) };
    });

    expect(outcome.found?.id).toBe(outcome.started.id);
    expect(outcome.found?.acceptanceFileVersion).toBeNull();
  });

  it('does not find a run when the searched key differs in one field', async () => {
    const found = await rolledBackAsEval(async (tx) => {
      await seedFiles(tx, 2);
      const stored = keyOf({ profileId: 'local-fast', control: 'aa' });
      await startRun(tx, { key: stored });
      const probes: readonly GateRunKey[] = [
        { ...stored, changesetId: null },
        { ...stored, changesetId: '00000000-0000-4000-8000-00000000c5e8' },
        { ...stored, scope: 'safety' },
        { ...stored, acceptanceFileVersion: 2 },
        { ...stored, acceptanceFileVersion: null },
        { ...stored, profileId: null },
        { ...stored, profileId: 'other' },
        { ...stored, control: null },
      ];
      const results: (string | null)[] = [];
      for (const probe of probes) {
        results.push(must(await runs.findOpen(tx, probe))?.id ?? null);
      }
      return results;
    });

    expect(found).toEqual([null, null, null, null, null, null, null, null]);
  });

  it('finds failed and cancelled runs and the newest of several', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      await seedFiles(tx, 1);
      const older = await startRun(tx);
      await haltRun(tx, older.id, older.epoch, 'failed');
      const newer = await startRun(tx);
      await haltRun(tx, newer.id, newer.epoch, 'cancelled');
      await sql`
        UPDATE eval.run SET started_at = '2026-03-01T00:00:00Z'::timestamptz WHERE id = ${older.id}::uuid
      `.execute(txOf(tx));
      await sql`
        UPDATE eval.run SET started_at = '2026-03-02T00:00:00Z'::timestamptz WHERE id = ${newer.id}::uuid
      `.execute(txOf(tx));
      return { newer: newer.id, found: must(await runs.findOpen(tx, keyOf())) };
    });

    expect(outcome.found?.id).toBe(outcome.newer);
    expect(outcome.found?.status).toBe('cancelled');
  });

  it('ignores completed runs and runs that are not probes', async () => {
    const found = await rolledBackAsEval(async (tx) => {
      await seedFiles(tx, 1);
      const done = await startRun(tx);
      await haltRun(tx, done.id, done.epoch, 'completed');
      await startRun(tx, { kind: 'full' });
      return must(await runs.findOpen(tx, keyOf()));
    });

    expect(found).toBeNull();
  });
});

describe.skipIf(!configured)('PgEvalRunRepository reopen', () => {
  it('raises the epoch of a failed run and marks it running again', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      await seedFiles(tx, 1);
      const started = await startRun(tx);
      must(await runs.finish(tx, started.id, 1, { status: 'failed', error: 'worker lost' }));
      const reopened = must(await runs.reopen(tx, started.id));
      return { reopened, found: must(await runs.findOpen(tx, keyOf())) };
    });

    expect(outcome.reopened.epoch).toBe(2);
    expect(outcome.found?.status).toBe('running');
    expect(outcome.found?.leaseEpoch).toBe(2);
    expect(outcome.found?.finishedAt).toBeNull();
  });

  it('reopens a cancelled run and a run that is still running', async () => {
    const epochs = await rolledBackAsEval(async (tx) => {
      await seedFiles(tx, 1);
      const cancelled = await startRun(tx);
      await haltRun(tx, cancelled.id, cancelled.epoch, 'cancelled');
      const running = await startRun(tx, { key: keyOf({ scope: 'safety' }) });
      return [
        must(await runs.reopen(tx, cancelled.id)).epoch,
        must(await runs.reopen(tx, running.id)).epoch,
        must(await runs.reopen(tx, running.id)).epoch,
      ];
    });

    expect(epochs).toEqual([2, 2, 3]);
  });

  it('refuses to reopen a completed run', async () => {
    const result = await rolledBackAsEval(async (tx) => {
      await seedFiles(tx, 1);
      const started = await startRun(tx);
      await haltRun(tx, started.id, started.epoch, 'completed');
      return runs.reopen(tx, started.id);
    });

    expect(codeOf(result)).toBe('conflict');
  });

  it('reports a run that does not exist as not found', async () => {
    const outcome = await rolledBackAsEval(async (tx) => ({
      missing: await runs.reopen(tx, sequentialUuid(LANE)),
      malformed: await runs.reopen(tx, 'not-a-uuid'),
    }));

    expect(codeOf(outcome.missing)).toBe('not_found');
    expect(codeOf(outcome.malformed)).toBe('not_found');
  });
});

describe.skipIf(!configured)('PgEvalRunRepository recordAnswers', () => {
  it('stores a batch and reports how many rows it inserted', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      await seedFiles(tx, 1);
      const first = await seedQuestion(tx);
      const second = await seedQuestion(tx);
      const started = await startRun(tx);
      const result = must(
        await runs.recordAnswers(tx, started.id, 1, [
          answerOf(first),
          answerOf(second, { arm: 'baseline', repeat: 2, correct: null, judgeConfidence: null }),
        ]),
      );
      return { result, stored: await answerCount(tx, started.id) };
    });

    expect(outcome.result).toEqual({ inserted: 2 });
    expect(outcome.stored).toBe(2);
  });

  it('skips a triple that is already stored and counts only the new rows', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      await seedFiles(tx, 1);
      const question = await seedQuestion(tx);
      const started = await startRun(tx);
      const first = must(await runs.recordAnswers(tx, started.id, 1, [answerOf(question)]));
      const repeated = must(await runs.recordAnswers(tx, started.id, 1, [answerOf(question)]));
      const mixed = must(
        await runs.recordAnswers(tx, started.id, 1, [
          answerOf(question, { answer: 'changed' }),
          answerOf(question, { repeat: 1 }),
        ]),
      );
      const kept = await sql<{ answer: string }>`
        SELECT answer FROM eval.answer
        WHERE run_id = ${started.id}::uuid AND repeat = 0
      `.execute(txOf(tx));
      return { first, repeated, mixed, kept: kept.rows[0]?.answer };
    });

    expect(outcome.first).toEqual({ inserted: 1 });
    expect(outcome.repeated).toEqual({ inserted: 0 });
    expect(outcome.mixed).toEqual({ inserted: 1 });
    expect(outcome.kept).toBe('Audit exports are kept for seven years.');
  });

  it('inserts one row when a batch repeats a triple inside itself', async () => {
    const result = await rolledBackAsEval(async (tx) => {
      await seedFiles(tx, 1);
      const question = await seedQuestion(tx);
      const started = await startRun(tx);
      return must(
        await runs.recordAnswers(tx, started.id, 1, [answerOf(question), answerOf(question)]),
      );
    });

    expect(result).toEqual({ inserted: 1 });
  });

  it('accepts an empty batch from the worker that holds the epoch', async () => {
    const result = await rolledBackAsEval(async (tx) => {
      await seedFiles(tx, 1);
      const started = await startRun(tx);
      return must(await runs.recordAnswers(tx, started.id, 1, []));
    });

    expect(result).toEqual({ inserted: 0 });
  });

  it('refuses epoch 1 after the run was reopened and inserts nothing', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      await seedFiles(tx, 1);
      const question = await seedQuestion(tx);
      const started = await startRun(tx);
      await haltRun(tx, started.id, 1, 'failed');
      const reopened = must(await runs.reopen(tx, started.id));
      const stale = await runs.recordAnswers(tx, started.id, 1, [answerOf(question)]);
      const current = await runs.recordAnswers(tx, started.id, reopened.epoch, [
        answerOf(question),
      ]);
      return { stale, current, stored: await answerCount(tx, started.id) };
    });

    expect(failureOf(outcome.stale)).toEqual({ code: 'conflict', message: 'stale_epoch' });
    expect(must(outcome.current)).toEqual({ inserted: 1 });
    expect(outcome.stored).toBe(1);
  });

  it('refuses answers for a run that has finished', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      await seedFiles(tx, 1);
      const question = await seedQuestion(tx);
      const started = await startRun(tx);
      await haltRun(tx, started.id, 1, 'completed');
      return {
        result: await runs.recordAnswers(tx, started.id, 1, [answerOf(question)]),
        stored: await answerCount(tx, started.id),
      };
    });

    expect(codeOf(outcome.result)).toBe('conflict');
    expect(outcome.stored).toBe(0);
  });

  it('reports a run that does not exist as not found', async () => {
    const result = await rolledBackAsEval(async (tx) => {
      const question = await seedQuestion(tx);
      return runs.recordAnswers(tx, sequentialUuid(LANE), 1, [answerOf(question)]);
    });

    expect(codeOf(result)).toBe('not_found');
  });

  it('refuses an answer for a question that does not exist', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      await seedFiles(tx, 1);
      const started = await startRun(tx);
      return attempt(tx, () =>
        runs.recordAnswers(tx, started.id, 1, [answerOf(sequentialUuid(LANE))]),
      );
    });

    expect(codeOf(outcome)).toBe('validation_failed');
  });

  it('refuses a malformed answer before any statement is sent', async () => {
    const outcome = await rolledBackAsEval(async (tx, pool) => {
      await seedFiles(tx, 1);
      const question = await seedQuestion(tx);
      const started = await startRun(tx);
      const before = pool.statements.length;
      const results = [
        await runs.recordAnswers(tx, started.id, 1, [answerOf(question, { judgeConfidence: 1.5 })]),
        await runs.recordAnswers(tx, started.id, 1, [
          answerOf(question, { arm: 'mystery' as unknown as EvalAnswerRow['arm'] }),
        ]),
        await runs.recordAnswers(tx, started.id, 1, [answerOf(question, { remoteTokens: -1 })]),
        await runs.recordAnswers(tx, started.id, 0, [answerOf(question)]),
      ];
      return { codes: results.map(codeOf), sent: pool.statements.length - before };
    });

    expect(outcome.codes).toEqual([
      'validation_failed',
      'validation_failed',
      'validation_failed',
      'validation_failed',
    ]);
    expect(outcome.sent).toBe(0);
  });
});

describe.skipIf(!configured)('PgEvalRunRepository updateParams and finish', () => {
  it('merges a patch into the parameters under the held epoch', async () => {
    const row = await rolledBackAsEval(async (tx) => {
      await seedFiles(tx, 1);
      const started = await startRun(tx, { params: { keep: 'this' } });
      must(await runs.updateParams(tx, started.id, 1, { probeScores: { a: 1 }, warnings: ['w'] }));
      must(await runs.updateParams(tx, started.id, 1, { warnings: ['w', 'x'] }));
      return must(await runs.findOpen(tx, keyOf()));
    });

    expect(row?.params['keep']).toBe('this');
    expect(row?.params['probeScores']).toEqual({ a: 1 });
    expect(row?.params['warnings']).toEqual(['w', 'x']);
    expect(row?.leaseEpoch).toBe(1);
  });

  it('refuses a patch under a stale epoch and one that tries to change the epoch', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      await seedFiles(tx, 1);
      const started = await startRun(tx);
      must(await runs.reopen(tx, started.id));
      return {
        stale: await runs.updateParams(tx, started.id, 1, { late: true }),
        forged: await runs.updateParams(tx, started.id, 2, { leaseEpoch: 1 }),
        row: must(await runs.findOpen(tx, keyOf())),
      };
    });

    expect(failureOf(outcome.stale).code).toBe('conflict');
    expect(codeOf(outcome.forged)).toBe('validation_failed');
    expect(outcome.row?.params['late']).toBeUndefined();
    expect(outcome.row?.leaseEpoch).toBe(2);
  });

  it('ends a run at the held epoch and keeps the error in the parameters', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      await seedFiles(tx, 1);
      const started = await startRun(tx);
      const finished = await runs.finish(tx, started.id, 1, {
        status: 'failed',
        error: 'sandbox replay failed',
      });
      return { finished, row: must(await runs.findOpen(tx, keyOf())) };
    });

    expect(codeOf(outcome.finished)).toBe('ok');
    expect(outcome.row?.status).toBe('failed');
    expect(outcome.row?.params['error']).toBe('sandbox replay failed');
    expect(outcome.row?.finishedAt).not.toBeNull();
  });

  it('leaves the run running when a worker with a stale epoch tries to end it', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      await seedFiles(tx, 1);
      const started = await startRun(tx);
      must(await runs.finish(tx, started.id, 1, { status: 'cancelled' }));
      must(await runs.reopen(tx, started.id));
      const stale = await runs.finish(tx, started.id, 1, { status: 'completed' });
      return { stale, row: must(await runs.findOpen(tx, keyOf())) };
    });

    expect(failureOf(outcome.stale).code).toBe('conflict');
    expect(outcome.row?.status).toBe('running');
    expect(outcome.row?.finishedAt).toBeNull();
  });

  it('refuses to end a run twice', async () => {
    const result = await rolledBackAsEval(async (tx) => {
      await seedFiles(tx, 1);
      const started = await startRun(tx);
      must(await runs.finish(tx, started.id, 1, { status: 'completed' }));
      return runs.finish(tx, started.id, 1, { status: 'failed' });
    });

    expect(codeOf(result)).toBe('conflict');
  });

  it('reports a run that does not exist as not found', async () => {
    const outcome = await rolledBackAsEval(async (tx) => ({
      finish: await runs.finish(tx, sequentialUuid(LANE), 1, { status: 'completed' }),
      patch: await runs.updateParams(tx, sequentialUuid(LANE), 1, { a: 1 }),
    }));

    expect(codeOf(outcome.finish)).toBe('not_found');
    expect(codeOf(outcome.patch)).toBe('not_found');
  });
});

describe.skipIf(!configured)('PgEvalRunRepository answeredKeys', () => {
  it('returns the scoring facts of every stored answer in a stable order', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      await seedFiles(tx, 1);
      const question = await seedQuestion(tx);
      const started = await startRun(tx);
      must(
        await runs.recordAnswers(tx, started.id, 1, [
          answerOf(question, { arm: 'treatment', repeat: 1 }),
          answerOf(question, {
            arm: 'baseline',
            correct: false,
            failureLabel: 'retrieval-miss',
            judgeConfidence: 0.5,
            remoteTokens: 0,
            tokens: 10,
          }),
          answerOf(question, { arm: 'qmd', correct: null, judgeConfidence: null }),
        ]),
      );
      return { question, keys: must(await runs.answeredKeys(tx, started.id)) };
    });

    expect(outcome.keys.map((row) => [row.arm, row.repeat])).toEqual([
      ['baseline', 0],
      ['qmd', 0],
      ['treatment', 1],
    ]);
    expect(outcome.keys[0]).toEqual({
      questionId: outcome.question,
      arm: 'baseline',
      repeat: 0,
      correct: false,
      failureLabel: 'retrieval-miss',
      judgeConfidence: 0.5,
      remoteTokens: 0,
      tokens: 10,
    });
    expect(outcome.keys[1]?.correct).toBeNull();
    expect(outcome.keys[1]?.judgeConfidence).toBeNull();
  });

  it('returns nothing for a run with no answers or an id that is not one', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      await seedFiles(tx, 1);
      const started = await startRun(tx);
      return {
        empty: must(await runs.answeredKeys(tx, started.id)),
        malformed: must(await runs.answeredKeys(tx, 'not-a-uuid')),
      };
    });

    expect(outcome).toEqual({ empty: [], malformed: [] });
  });
});

describe.skipIf(!configured)('PgEvalRunRepository remoteTokensSince', () => {
  it('sums only the answers paid at or after the cutoff', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      await seedFiles(tx, 1);
      const early = await seedQuestion(tx);
      const onTheLine = await seedQuestion(tx);
      const late = await seedQuestion(tx);
      const started = await startRun(tx);
      must(
        await runs.recordAnswers(tx, started.id, 1, [
          answerOf(early, { remoteTokens: 100 }),
          answerOf(onTheLine, { remoteTokens: 20 }),
          answerOf(late, { remoteTokens: 3 }),
        ]),
      );
      await paidAt(tx, started.id, early, '2026-03-04T23:59:59.000Z');
      await paidAt(tx, started.id, onTheLine, '2026-03-05T00:00:00.000Z');
      await paidAt(tx, started.id, late, '2026-03-05T08:00:00.000Z');
      return {
        sinceMidnight: must(await runs.remoteTokensSince(tx, '2026-03-05T00:00:00.000Z')),
        sincePreviousDay: must(await runs.remoteTokensSince(tx, '2026-03-04T00:00:00.000Z')),
        afterAll: must(await runs.remoteTokensSince(tx, '2026-03-06T00:00:00.000Z')),
      };
    });

    expect(outcome).toEqual({ sinceMidnight: 23, sincePreviousDay: 123, afterAll: 0 });
  });

  it('charges an answer to the day it was paid even when the run resumes on the next day', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      await seedFiles(tx, 1);
      const first = await seedQuestion(tx);
      const second = await seedQuestion(tx);
      const started = await startRun(tx);
      must(await runs.recordAnswers(tx, started.id, 1, [answerOf(first, { remoteTokens: 40 })]));
      await paidAt(tx, started.id, first, '2026-03-04T23:59:00.000Z');
      await haltRun(tx, started.id, 1, 'failed');
      const reopened = must(await runs.reopen(tx, started.id));
      must(
        await runs.recordAnswers(tx, started.id, reopened.epoch, [
          answerOf(second, { remoteTokens: 7 }),
        ]),
      );
      await paidAt(tx, started.id, second, '2026-03-05T00:01:00.000Z');
      return {
        firstDay: must(await runs.remoteTokensSince(tx, '2026-03-04T00:00:00.000Z')),
        secondDay: must(await runs.remoteTokensSince(tx, '2026-03-05T00:00:00.000Z')),
      };
    });

    expect(outcome).toEqual({ firstDay: 47, secondDay: 7 });
  });

  it('counts the answers of probe runs only', async () => {
    const total = await rolledBackAsEval(async (tx) => {
      await seedFiles(tx, 1);
      const question = await seedQuestion(tx);
      const probe = await startRun(tx);
      const full = await startRun(tx, { kind: 'full', key: null });
      must(await runs.recordAnswers(tx, probe.id, 1, [answerOf(question, { remoteTokens: 5 })]));
      must(await runs.recordAnswers(tx, full.id, 1, [answerOf(question, { remoteTokens: 500 })]));
      return must(await runs.remoteTokensSince(tx, '2000-01-01T00:00:00.000Z'));
    });

    expect(total).toBe(5);
  });

  it('is zero when nothing was paid and refuses a cutoff that is not a timestamp', async () => {
    const outcome = await rolledBackAsEval(async (tx) => ({
      none: must(await runs.remoteTokensSince(tx, '2000-01-01T00:00:00.000Z')),
      invalid: await runs.remoteTokensSince(tx, 'yesterday'),
    }));

    expect(outcome.none).toBe(0);
    expect(codeOf(outcome.invalid)).toBe('validation_failed');
  });
});

describe.skipIf(!configured)('PgEvalRunRepository matrixRows', () => {
  async function finishedRun(
    tx: EvalTx,
    input: {
      readonly kind: EvalRunKind;
      readonly day: number;
      readonly answers: readonly EvalAnswerRow[];
      readonly status?: 'completed' | 'failed';
    },
  ): Promise<string> {
    const started = await startRun(tx, { kind: input.kind, key: null });
    must(await runs.recordAnswers(tx, started.id, 1, input.answers));
    await haltRun(tx, started.id, 1, input.status ?? 'completed');
    await sql`
      UPDATE eval.run SET started_at = ${`2026-03-${String(input.day).padStart(2, '0')}T00:00:00Z`}::timestamptz
      WHERE id = ${started.id}::uuid
    `.execute(txOf(tx));
    return started.id;
  }

  it('returns the newest runs oldest first with one 0/1 value per scored question', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      await seedFiles(tx, 1);
      const a = await seedQuestion(tx);
      const b = await seedQuestion(tx);
      const oldest = await finishedRun(tx, {
        kind: 'baseline',
        day: 1,
        answers: [answerOf(a, { correct: false }), answerOf(b)],
      });
      const middle = await finishedRun(tx, {
        kind: 'full',
        day: 2,
        answers: [answerOf(a), answerOf(b)],
      });
      const newest = await finishedRun(tx, {
        kind: 'full',
        day: 3,
        answers: [answerOf(a), answerOf(b, { correct: false })],
      });
      return {
        a,
        b,
        ids: { oldest, middle, newest },
        all: must(await runs.matrixRows(tx, 10)),
        last: must(await runs.matrixRows(tx, 2)),
      };
    });

    expect(outcome.all).toEqual([
      { runId: outcome.ids.oldest, row: { [outcome.a]: 0, [outcome.b]: 1 } },
      { runId: outcome.ids.middle, row: { [outcome.a]: 1, [outcome.b]: 1 } },
      { runId: outcome.ids.newest, row: { [outcome.a]: 1, [outcome.b]: 0 } },
    ]);
    expect(outcome.last.map((entry) => entry.runId)).toEqual([
      outcome.ids.middle,
      outcome.ids.newest,
    ]);
  });

  it('counts a question as correct only when every scored repeat of it is correct', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      await seedFiles(tx, 1);
      const question = await seedQuestion(tx);
      const id = await finishedRun(tx, {
        kind: 'full',
        day: 1,
        answers: [
          answerOf(question, { repeat: 0, correct: true }),
          answerOf(question, { repeat: 1, correct: false }),
          answerOf(question, { repeat: 2, correct: null }),
        ],
      });
      return { question, id, rows: must(await runs.matrixRows(tx, 5)) };
    });

    expect(outcome.rows).toEqual([{ runId: outcome.id, row: { [outcome.question]: 0 } }]);
  });

  it('leaves out unfinished runs, gate probe runs, other arms, unscored answers and questions that are not confirmed', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      await seedFiles(tx, 1);
      const confirmed = await seedQuestion(tx);
      const drafted = await seedQuestion(tx, { status: 'drafted' });
      const kept = await finishedRun(tx, {
        kind: 'full',
        day: 1,
        answers: [
          answerOf(confirmed),
          answerOf(drafted),
          answerOf(confirmed, { arm: 'baseline', correct: false }),
        ],
      });
      await finishedRun(tx, {
        kind: 'full',
        day: 2,
        status: 'failed',
        answers: [answerOf(confirmed)],
      });
      await finishedRun(tx, { kind: 'probe', day: 3, answers: [answerOf(confirmed)] });
      await startRun(tx, { kind: 'full', key: null });
      return { confirmed, kept, rows: must(await runs.matrixRows(tx, 10)) };
    });

    expect(outcome.rows).toEqual([{ runId: outcome.kept, row: { [outcome.confirmed]: 1 } }]);
  });

  it('keeps a finished run that scored nothing as an empty row', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      await seedFiles(tx, 1);
      const id = await finishedRun(tx, { kind: 'baseline', day: 1, answers: [] });
      return { id, rows: must(await runs.matrixRows(tx, 3)) };
    });

    expect(outcome.rows).toEqual([{ runId: outcome.id, row: {} }]);
  });

  it('is empty without runs and refuses a limit that is not a positive whole number', async () => {
    const outcome = await rolledBackAsEval(async (tx) => ({
      none: must(await runs.matrixRows(tx, 5)),
      zero: await runs.matrixRows(tx, 0),
      fraction: await runs.matrixRows(tx, 1.5),
    }));

    expect(outcome.none).toEqual([]);
    expect(codeOf(outcome.zero)).toBe('validation_failed');
    expect(codeOf(outcome.fraction)).toBe('validation_failed');
  });
});

describe.skipIf(!configured)('PgAcceptanceRepository', () => {
  it('writes each version as the next one with the hash of its canonical content', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      await seedFiles(tx, 2);
      const rows = await sql<{ version: number; content_sha256: string }>`
        SELECT version, content_sha256 FROM eval.acceptance_file ORDER BY version
      `.execute(txOf(tx));
      return {
        rows: rows.rows,
        current: must(await acceptance.current(tx)),
        first: must(await acceptance.get(tx, 1)),
      };
    });

    expect(outcome.rows).toEqual([
      { version: 1, content_sha256: sha256Hex(canonicalJson(acceptanceFileOf(1))) },
      { version: 2, content_sha256: sha256Hex(canonicalJson(acceptanceFileOf(2))) },
    ]);
    expect(outcome.current).toEqual(acceptanceFileOf(2));
    expect(outcome.first).toEqual(acceptanceFileOf(1));
  });

  it('has no current file before the first insert and no file for an unknown version', async () => {
    const outcome = await rolledBackAsEval(async (tx) => ({
      current: must(await acceptance.current(tx)),
      version: must(await acceptance.currentVersion(tx)),
      missing: must(await acceptance.get(tx, 3)),
      invalid: must(await acceptance.get(tx, 0)),
    }));

    expect(outcome).toEqual({ current: null, version: null, missing: null, invalid: null });
  });

  it('refuses a version that is not the successor of the newest and stores nothing', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      const gapOnEmpty = await attempt(tx, () => acceptance.insert(tx, acceptanceFileOf(5)));
      await seedFiles(tx, 2);
      const repeated = await attempt(tx, () => acceptance.insert(tx, acceptanceFileOf(2)));
      const gap = await attempt(tx, () => acceptance.insert(tx, acceptanceFileOf(4)));
      const total = await sql<{ total: number }>`
        SELECT count(*)::int AS total FROM eval.acceptance_file
      `.execute(txOf(tx));
      return { gapOnEmpty, repeated, gap, total: total.rows[0]?.total };
    });

    expect(codeOf(outcome.gapOnEmpty)).toBe('conflict');
    expect(codeOf(outcome.repeated)).toBe('conflict');
    expect(codeOf(outcome.gap)).toBe('conflict');
    expect(outcome.total).toBe(2);
  });

  it('refuses a file that does not match the acceptance schema', async () => {
    const result = await rolledBackAsEval(async (tx) =>
      acceptance.insert(tx, {
        ...acceptanceFileOf(1),
        questionIds: Array.from({ length: 91 }, () => sequentialUuid(LANE)),
      }),
    );

    expect(codeOf(result)).toBe('validation_failed');
  });

  it('fails as a schema mismatch when the stored content names another version', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      await seedFiles(tx, 1);
      await sql`
        UPDATE eval.acceptance_file
        SET content = jsonb_set(content, '{version}', '9'::jsonb)
        WHERE version = 1
      `.execute(txOf(tx));
      return { get: await acceptance.get(tx, 1), current: await acceptance.current(tx) };
    });

    expect(codeOf(outcome.get)).toBe('schema_mismatch');
    expect(codeOf(outcome.current)).toBe('schema_mismatch');
  });

  it('reports the newest version with the stored hash', async () => {
    const version = await rolledBackAsEval(async (tx) => {
      await seedFiles(tx, 3);
      return must(await acceptance.currentVersion(tx));
    });

    expect(version).toEqual({
      version: 3,
      sha256: sha256Hex(canonicalJson(acceptanceFileOf(3))),
    });
  });
});

describe.skipIf(!configured)('PgAcceptanceFileSource', () => {
  async function withSource<T>(
    login: string | undefined,
    run: (uow: PgEvalUnitOfWork, source: PgAcceptanceFileSource) => Promise<T>,
  ): Promise<T> {
    if (login === undefined) {
      throw new Error('database test urls are not configured');
    }
    const handle = createDatabase({ connectionString: login });
    try {
      const uow = new PgEvalUnitOfWork(handle.db);
      return await run(uow, new PgAcceptanceFileSource(uow, acceptance));
    } finally {
      await handle.close();
    }
  }

  it('returns null while no acceptance file has been frozen', async () => {
    await clearFiles();
    const result = await withSource(evalTestDatabaseUrl(), (_uow, source) => source.current());

    expect(must(result)).toBeNull();
  });

  it('returns the version and hash of the highest version after two inserts', async () => {
    await clearFiles();
    try {
      const result = await withSource(evalTestDatabaseUrl(), async (uow, source) => {
        await uow.run(async (tx) => {
          must(await acceptance.insert(tx, acceptanceFileOf(1)));
          must(await acceptance.insert(tx, acceptanceFileOf(2)));
        });
        return source.current();
      });

      expect(must(result)).toEqual({
        version: 2,
        sha256: sha256Hex(canonicalJson(acceptanceFileOf(2))),
      });
    } finally {
      await clearFiles();
    }
  });

  it('fails closed when its unit of work does not hold the eval role', async () => {
    const result = await withSource(ownerTestDatabaseUrl(), (_uow, source) => source.current());

    expect(codeOf(result)).toBe('forbidden');
  });
});
