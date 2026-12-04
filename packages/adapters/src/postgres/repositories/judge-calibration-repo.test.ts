// SPDX-License-Identifier: Apache-2.0
import type { EvalAnswerRow, EvalTx, JudgeLabelRow, JudgeMeasurement } from '@ambrosio/app-eval';
import { describe, expect, it } from 'vitest';

import { sql } from 'kysely';

import { txOf } from '../unit-of-work.js';
import {
  TestClock,
  attempt,
  codeOf,
  goldenQuestionOf,
  must,
  rolledBackAsEval,
  sequentialUuid,
} from './eval-db-test.js';
import { PgGoldenQuestionRepository } from './eval-golden-repo.js';
import { PgEvalRunRepository } from './eval-runs-repo.js';
import { PgJudgeCalibrationRepository } from './judge-calibration-repo.js';
import { databaseTestsConfigured } from './repository-db-test.js';

const configured = databaseTestsConfigured();
const LANE = 4;
const PROMPT = 'a'.repeat(64);
const MODEL = 'judge-model-2026-01';

const questions = new PgGoldenQuestionRepository(new TestClock('2026-03-05T10:00:00.000Z'));
const runs = new PgEvalRunRepository();

function repositoryOf(promptHash = PROMPT, modelVersion = MODEL): PgJudgeCalibrationRepository {
  return new PgJudgeCalibrationRepository({ promptHash, modelVersion });
}

function labelOf(questionId: string | null, overrides: Partial<JudgeLabelRow> = {}): JudgeLabelRow {
  return {
    id: sequentialUuid(LANE),
    questionId,
    unitRevisionId: null,
    flavourFamily: 'general',
    supportLabel: 'entailed',
    labelledAt: '2026-03-05T09:00:00.000Z',
    ...overrides,
  };
}

function measurementOf(overrides: Partial<JudgeMeasurement> = {}): JudgeMeasurement {
  return {
    profile: 'local-judge',
    flavourFamily: 'general',
    measuredAt: '2026-03-05T09:00:00.000Z',
    promptHash: PROMPT,
    modelVersion: MODEL,
    modelFamily: 'qwen',
    correct: 41,
    total: 50,
    plattA: 1.25,
    plattB: -0.5,
    ece: 0.04,
    ...overrides,
  };
}

function answerOf(questionId: string, overrides: Partial<EvalAnswerRow> = {}): EvalAnswerRow {
  return {
    questionId,
    arm: 'treatment',
    repeat: 0,
    correct: null,
    failureLabel: null,
    judgeConfidence: null,
    remoteTokens: 0,
    tokens: 100,
    answer: 'Audit exports are kept for seven years.',
    citations: ['gh:acme/brain@abcdef1:docs/retention.md#L1-L4'],
    manifestKeys: ['policy/audit-retention'],
    latencyMs: 10,
    ...overrides,
  };
}

async function seedQuestion(tx: EvalTx): Promise<string> {
  const question = goldenQuestionOf(LANE);
  must(await questions.insert(tx, question));
  return question.id;
}

async function startRun(tx: EvalTx): Promise<string> {
  return must(
    await runs.start(tx, { kind: 'full', acceptanceFileVersion: null, key: null, params: {} }),
  ).id;
}

async function paidAt(tx: EvalTx, runId: string, questionId: string, at: string): Promise<void> {
  await sql`
    UPDATE eval.answer SET paid_at = ${at}::timestamptz
    WHERE run_id = ${runId}::uuid AND question_id = ${questionId}::uuid
  `.execute(txOf(tx));
}

describe('PgJudgeCalibrationRepository construction', () => {
  it('refuses an empty prompt hash', () => {
    expect(() => repositoryOf('')).toThrow(/prompt hash/);
  });

  it('refuses an empty model version', () => {
    expect(() => repositoryOf(PROMPT, '')).toThrow(/model version/);
  });
});

describe.skipIf(!configured)('PgJudgeCalibrationRepository labels', () => {
  it('stores an owner label for a question', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      const questionId = await seedQuestion(tx);
      const label = labelOf(questionId, { supportLabel: 'partial' });
      const stored = await repositoryOf().insertLabel(tx, label);
      const rows = await sql<{ support_label: string; flavour_family: string }>`
        SELECT support_label, flavour_family FROM eval.judge_label WHERE id = ${label.id}::uuid
      `.execute(txOf(tx));
      return { stored, row: rows.rows[0] };
    });

    expect(codeOf(outcome.stored)).toBe('ok');
    expect(outcome.row).toEqual({ support_label: 'partial', flavour_family: 'general' });
  });

  it('stores a label that names a unit revision instead of a question', async () => {
    const stored = await rolledBackAsEval(async (tx) =>
      repositoryOf().insertLabel(tx, labelOf(null, { unitRevisionId: sequentialUuid(LANE) })),
    );

    expect(codeOf(stored)).toBe('ok');
  });

  it('refuses a label that names neither a question nor a unit revision', async () => {
    const stored = await rolledBackAsEval(async (tx) =>
      repositoryOf().insertLabel(tx, labelOf(null)),
    );

    expect(codeOf(stored)).toBe('validation_failed');
  });

  it('refuses a support label outside the vocabulary', async () => {
    const stored = await rolledBackAsEval(async (tx) => {
      const questionId = await seedQuestion(tx);
      return repositoryOf().insertLabel(
        tx,
        labelOf(questionId, { supportLabel: 'maybe' as unknown as JudgeLabelRow['supportLabel'] }),
      );
    });

    expect(codeOf(stored)).toBe('validation_failed');
  });

  it('refuses a label for a question that does not exist', async () => {
    const stored = await rolledBackAsEval(async (tx) =>
      attempt(tx, () => repositoryOf().insertLabel(tx, labelOf(sequentialUuid(LANE)))),
    );

    expect(codeOf(stored)).toBe('validation_failed');
  });

  it('refuses a second label that reuses an id', async () => {
    const stored = await rolledBackAsEval(async (tx) => {
      const questionId = await seedQuestion(tx);
      const first = labelOf(questionId);
      must(await repositoryOf().insertLabel(tx, first));
      return attempt(tx, () =>
        repositoryOf().insertLabel(tx, labelOf(questionId, { id: first.id })),
      );
    });

    expect(codeOf(stored)).toBe('conflict');
  });
});

describe.skipIf(!configured)('PgJudgeCalibrationRepository blinded list', () => {
  it('lists the claim and its cited locators with no verdict or model field', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      const questionId = await seedQuestion(tx);
      const runId = await startRun(tx);
      must(
        await runs.recordAnswers(tx, runId, 1, [
          answerOf(questionId, { judgeConfidence: 0.7731, failureLabel: 'reading-miss' }),
        ]),
      );
      const listed = must(await repositoryOf().listUnlabelledBlinded(tx, 10));
      return { questionId, listed };
    });

    expect(outcome.listed).toEqual([
      {
        id: outcome.questionId,
        claim: 'Audit exports are kept for seven years.',
        evidence: ['gh:acme/brain@abcdef1:docs/retention.md#L1-L4'],
        flavourFamily: 'general',
      },
    ]);
    for (const item of outcome.listed) {
      expect(Object.keys(item).sort()).toEqual(['claim', 'evidence', 'flavourFamily', 'id']);
    }
    const serialised = JSON.stringify(outcome.listed);
    expect(serialised).not.toContain('0.7731');
    expect(serialised).not.toContain('reading-miss');
    expect(serialised).not.toContain('treatment');
  });

  it('leaves out answers a judge scored, answers with a label and answers with no text', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      const waiting = await seedQuestion(tx);
      const scored = await seedQuestion(tx);
      const labelled = await seedQuestion(tx);
      const blank = await seedQuestion(tx);
      const runId = await startRun(tx);
      must(
        await runs.recordAnswers(tx, runId, 1, [
          answerOf(waiting),
          answerOf(scored, { correct: true, judgeConfidence: 0.9 }),
          answerOf(labelled),
          answerOf(blank, { answer: '' }),
        ]),
      );
      must(await repositoryOf().insertLabel(tx, labelOf(labelled)));
      const listed = must(await repositoryOf().listUnlabelledBlinded(tx, 10));
      return { waiting, ids: listed.map((item) => item.id) };
    });

    expect(outcome.ids).toEqual([outcome.waiting]);
  });

  it('lists a question once, with its newest answer, and the oldest waiting question first', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      const first = await seedQuestion(tx);
      const second = await seedQuestion(tx);
      const runId = await startRun(tx);
      must(
        await runs.recordAnswers(tx, runId, 1, [
          answerOf(first, { repeat: 0, answer: 'older answer' }),
          answerOf(first, { repeat: 1, answer: 'newer answer' }),
          answerOf(second, { answer: 'second question answer' }),
        ]),
      );
      await sql`
        UPDATE eval.answer SET paid_at = '2026-03-01T00:00:00Z'::timestamptz
        WHERE question_id = ${first}::uuid AND repeat = 0
      `.execute(txOf(tx));
      await sql`
        UPDATE eval.answer SET paid_at = '2026-03-03T00:00:00Z'::timestamptz
        WHERE question_id = ${first}::uuid AND repeat = 1
      `.execute(txOf(tx));
      await paidAt(tx, runId, second, '2026-03-02T00:00:00Z');
      const listed = must(await repositoryOf().listUnlabelledBlinded(tx, 10));
      return { first, second, listed };
    });

    expect(outcome.listed.map((item) => [item.id, item.claim])).toEqual([
      [outcome.second, 'second question answer'],
      [outcome.first, 'newer answer'],
    ]);
  });

  it('honours the limit', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      const ids: string[] = [];
      for (let index = 0; index < 3; index += 1) {
        ids.push(await seedQuestion(tx));
      }
      const runId = await startRun(tx);
      must(
        await runs.recordAnswers(
          tx,
          runId,
          1,
          ids.map((id) => answerOf(id)),
        ),
      );
      return must(await repositoryOf().listUnlabelledBlinded(tx, 2));
    });

    expect(outcome).toHaveLength(2);
  });

  it('is empty when nothing waits and refuses a limit outside its range', async () => {
    const outcome = await rolledBackAsEval(async (tx) => ({
      none: must(await repositoryOf().listUnlabelledBlinded(tx, 5)),
      zero: await repositoryOf().listUnlabelledBlinded(tx, 0),
      huge: await repositoryOf().listUnlabelledBlinded(tx, 501),
    }));

    expect(outcome.none).toEqual([]);
    expect(codeOf(outcome.zero)).toBe('validation_failed');
    expect(codeOf(outcome.huge)).toBe('validation_failed');
  });

  it('fails as a schema mismatch when stored citations are not a list of text', async () => {
    const result = await rolledBackAsEval(async (tx) => {
      const questionId = await seedQuestion(tx);
      const runId = await startRun(tx);
      must(await runs.recordAnswers(tx, runId, 1, [answerOf(questionId)]));
      await sql`
        UPDATE eval.answer SET citations = '[1, 2]'::jsonb WHERE run_id = ${runId}::uuid
      `.execute(txOf(tx));
      return repositoryOf().listUnlabelledBlinded(tx, 5);
    });

    expect(codeOf(result)).toBe('schema_mismatch');
  });
});

describe.skipIf(!configured)('PgJudgeCalibrationRepository measurements', () => {
  it('stores a measurement and reads back every field', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      const measurement = measurementOf();
      const stored = await repositoryOf().recordMeasurement(tx, measurement);
      return {
        measurement,
        stored,
        latest: await repositoryOf().latestMeasurement(tx, 'local-judge'),
      };
    });

    expect(codeOf(outcome.stored)).toBe('ok');
    expect(must(outcome.latest)).toEqual(outcome.measurement);
  });

  it('keeps empty calibration values as nulls', async () => {
    const latest = await rolledBackAsEval(async (tx) => {
      must(
        await repositoryOf().recordMeasurement(
          tx,
          measurementOf({ plattA: null, plattB: null, ece: null }),
        ),
      );
      return must(await repositoryOf().latestMeasurement(tx, 'local-judge'));
    });

    expect(latest?.plattA).toBeNull();
    expect(latest?.plattB).toBeNull();
    expect(latest?.ece).toBeNull();
  });

  it('returns the newest measurement of the profile', async () => {
    const latest = await rolledBackAsEval(async (tx) => {
      must(
        await repositoryOf().recordMeasurement(
          tx,
          measurementOf({ measuredAt: '2026-03-01T00:00:00.000Z', correct: 30 }),
        ),
      );
      must(
        await repositoryOf().recordMeasurement(
          tx,
          measurementOf({ measuredAt: '2026-03-03T00:00:00.000Z', correct: 45 }),
        ),
      );
      must(
        await repositoryOf().recordMeasurement(
          tx,
          measurementOf({ measuredAt: '2026-03-02T00:00:00.000Z', correct: 35 }),
        ),
      );
      return must(await repositoryOf().latestMeasurement(tx, 'local-judge'));
    });

    expect(latest?.correct).toBe(45);
  });

  it('hides a measurement taken under another prompt hash', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      must(await repositoryOf().recordMeasurement(tx, measurementOf()));
      return {
        sameHash: must(await repositoryOf().latestMeasurement(tx, 'local-judge')),
        newHash: must(await repositoryOf('b'.repeat(64)).latestMeasurement(tx, 'local-judge')),
      };
    });

    expect(outcome.sameHash).not.toBeNull();
    expect(outcome.newHash).toBeNull();
  });

  it('hides a measurement taken under another model version', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      must(await repositoryOf().recordMeasurement(tx, measurementOf()));
      return must(
        await repositoryOf(PROMPT, 'judge-model-2026-02').latestMeasurement(tx, 'local-judge'),
      );
    });

    expect(outcome).toBeNull();
  });

  it('prefers an older current measurement over a newer one from another prompt', async () => {
    const latest = await rolledBackAsEval(async (tx) => {
      must(
        await repositoryOf().recordMeasurement(
          tx,
          measurementOf({ measuredAt: '2026-03-01T00:00:00.000Z', correct: 30 }),
        ),
      );
      must(
        await repositoryOf().recordMeasurement(
          tx,
          measurementOf({
            measuredAt: '2026-03-04T00:00:00.000Z',
            promptHash: 'c'.repeat(64),
            correct: 49,
          }),
        ),
      );
      return must(await repositoryOf().latestMeasurement(tx, 'local-judge'));
    });

    expect(latest?.correct).toBe(30);
  });

  it('reads the general flavour family and the asked profile only', async () => {
    const outcome = await rolledBackAsEval(async (tx) => {
      must(
        await repositoryOf().recordMeasurement(
          tx,
          measurementOf({ flavourFamily: 'code', correct: 10 }),
        ),
      );
      must(
        await repositoryOf().recordMeasurement(
          tx,
          measurementOf({ profile: 'other-judge', correct: 20 }),
        ),
      );
      return {
        onlyOtherFamily: must(await repositoryOf().latestMeasurement(tx, 'local-judge')),
        otherProfile: must(await repositoryOf().latestMeasurement(tx, 'other-judge')),
        unknown: must(await repositoryOf().latestMeasurement(tx, 'missing-judge')),
      };
    });

    expect(outcome.onlyOtherFamily).toBeNull();
    expect(outcome.otherProfile?.correct).toBe(20);
    expect(outcome.unknown).toBeNull();
  });

  it('refuses a second measurement of the same profile, family and instant', async () => {
    const result = await rolledBackAsEval(async (tx) => {
      must(await repositoryOf().recordMeasurement(tx, measurementOf()));
      return attempt(tx, () => repositoryOf().recordMeasurement(tx, measurementOf({ correct: 1 })));
    });

    expect(codeOf(result)).toBe('conflict');
  });

  it('refuses more correct answers than the total and values that are not finite', async () => {
    const outcome = await rolledBackAsEval(async (tx) => ({
      overCount: await repositoryOf().recordMeasurement(tx, measurementOf({ correct: 51 })),
      negative: await repositoryOf().recordMeasurement(tx, measurementOf({ correct: -1 })),
      notFinite: await repositoryOf().recordMeasurement(tx, measurementOf({ ece: Number.NaN })),
      fractional: await repositoryOf().recordMeasurement(tx, measurementOf({ total: 50.5 })),
      badInstant: await repositoryOf().recordMeasurement(tx, measurementOf({ measuredAt: 'soon' })),
      blankProfile: await repositoryOf().recordMeasurement(tx, measurementOf({ profile: '' })),
    }));

    expect(Object.values(outcome).map(codeOf)).toEqual(Array(6).fill('validation_failed'));
  });
});
