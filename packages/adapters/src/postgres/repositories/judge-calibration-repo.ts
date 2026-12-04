// SPDX-License-Identifier: Apache-2.0
/**
 * PostgreSQL repository of judge calibration: the owner's support labels and the stored
 * measurements of each judge profile. Every method takes an `EvalTx`.
 *
 * The list of items still waiting for an owner label is blinded. It is built from the answers no
 * judge has scored, selects only the claim and the locators it cites, and never reads a verdict,
 * confidence, failure label, arm or model column, so the labelling screen cannot be anchored by
 * what a judge or a model said.
 *
 * A measurement describes one prompt and one model version. `latestMeasurement` returns the newest
 * measurement of the `general` flavour family that carries the prompt hash and model version this
 * repository was built with, so a measurement taken under another prompt or model is never
 * mistaken for the current calibration.
 */

import type {
  BlindedLabelItem,
  EvalTx,
  JudgeCalibrationRepository,
  JudgeLabelRow,
  JudgeMeasurement,
} from '@ambrosio/app-eval';
import { appError, err, invariant, ok, type Result } from '@ambrosio/kernel';
import { SupportLabelSchema } from '@ambrosio/schemas';
import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { sql } from 'kysely';

import { txOf } from '../unit-of-work.js';
import { decodeStored, errOf, isoOf } from './repository-support.js';

const GENERAL_FAMILY = 'general';
const MAX_BLINDED_ITEMS = 500;
const UUID_TEXT = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';

const NullableNumber = Type.Union([Type.Number(), Type.Null()]);

const LabelSchema = Type.Object({
  id: Type.String({ pattern: UUID_TEXT }),
  questionId: Type.Union([Type.String({ pattern: UUID_TEXT }), Type.Null()]),
  unitRevisionId: Type.Union([Type.String({ pattern: UUID_TEXT }), Type.Null()]),
  flavourFamily: Type.String({ minLength: 1 }),
  supportLabel: SupportLabelSchema,
  labelledAt: Type.String({ minLength: 1 }),
});

const MeasurementSchema = Type.Object({
  profile: Type.String({ minLength: 1 }),
  flavourFamily: Type.String({ minLength: 1 }),
  measuredAt: Type.String({ minLength: 1 }),
  promptHash: Type.String({ minLength: 1 }),
  modelVersion: Type.String({ minLength: 1 }),
  modelFamily: Type.String({ minLength: 1 }),
  correct: Type.Integer({ minimum: 0 }),
  total: Type.Integer({ minimum: 0 }),
  plattA: NullableNumber,
  plattB: NullableNumber,
  ece: NullableNumber,
});

const EvidenceSchema = Type.Array(Type.String());

type MeasurementRow = {
  profile: string;
  flavour_family: string;
  measured_at: Date;
  prompt_hash: string;
  model_version: string;
  model_family: string;
  correct: number;
  total: number;
  platt_a: number | null;
  platt_b: number | null;
  ece: number | null;
};

function finiteOrNull(value: number | null): boolean {
  return value === null || Number.isFinite(value);
}

function checkLabel(label: JudgeLabelRow): Result<void> {
  if (!Value.Check(LabelSchema, label) || Number.isNaN(Date.parse(label.labelledAt))) {
    return err(appError('validation_failed', 'judge label does not match its schema'));
  }
  if (label.questionId === null && label.unitRevisionId === null) {
    return err(appError('validation_failed', 'a label names a question or a unit revision'));
  }
  return ok(undefined);
}

function checkMeasurement(m: JudgeMeasurement): Result<void> {
  if (
    !Value.Check(MeasurementSchema, m) ||
    Number.isNaN(Date.parse(m.measuredAt)) ||
    m.correct > m.total ||
    !finiteOrNull(m.plattA) ||
    !finiteOrNull(m.plattB) ||
    !finiteOrNull(m.ece)
  ) {
    return err(appError('validation_failed', 'judge measurement does not match its schema'));
  }
  return ok(undefined);
}

export type JudgeCurrentVersions = {
  /** Hash of the judge prompt in force. */
  readonly promptHash: string;
  /** Version of the judge model in force. */
  readonly modelVersion: string;
};

export class PgJudgeCalibrationRepository implements JudgeCalibrationRepository {
  private readonly current: JudgeCurrentVersions;

  constructor(current: JudgeCurrentVersions) {
    invariant(current.promptHash.length > 0, 'the current prompt hash must not be empty');
    invariant(current.modelVersion.length > 0, 'the current model version must not be empty');
    this.current = current;
  }

  async insertLabel(tx: EvalTx, label: JudgeLabelRow): Promise<Result<void>> {
    const checked = checkLabel(label);
    if (!checked.ok) {
      return checked;
    }
    try {
      await sql`
        INSERT INTO eval.judge_label (
          id, question_id, unit_revision_id, flavour_family, support_label, labelled_at
        ) VALUES (
          ${label.id}::uuid, ${label.questionId}::uuid, ${label.unitRevisionId}::uuid,
          ${label.flavourFamily}, ${label.supportLabel}, ${label.labelledAt}::timestamptz
        )
      `.execute(txOf(tx));
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  /**
   * One item per question whose newest answer no judge has scored and no label covers, oldest
   * first. The claim is the answer text and the evidence is the locators it cites.
   */
  async listUnlabelledBlinded(
    tx: EvalTx,
    limit: number,
  ): Promise<Result<readonly BlindedLabelItem[]>> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_BLINDED_ITEMS) {
      return err(
        appError(
          'validation_failed',
          `limit must be a whole number from 1 to ${MAX_BLINDED_ITEMS}`,
        ),
      );
    }
    try {
      const result = await sql<{ id: string; claim: string; evidence: unknown }>`
        SELECT waiting.id, waiting.claim, waiting.evidence
        FROM (
          SELECT DISTINCT ON (a.question_id)
            a.question_id AS id, a.answer AS claim, a.citations AS evidence, a.paid_at
          FROM eval.answer a
          WHERE a.correct IS NULL
            AND a.answer IS NOT NULL
            AND a.answer <> ''
            AND NOT EXISTS (
              SELECT 1 FROM eval.judge_label l WHERE l.question_id = a.question_id
            )
          ORDER BY a.question_id, a.paid_at DESC, a.run_id, a.arm, a.repeat
        ) waiting
        ORDER BY waiting.paid_at, waiting.id
        LIMIT ${limit}::int
      `.execute(txOf(tx));
      const items: BlindedLabelItem[] = [];
      for (const row of result.rows) {
        const evidence = decodeStored(EvidenceSchema, row.evidence, 'answer citations');
        if (!evidence.ok) {
          return evidence;
        }
        items.push({
          id: row.id,
          claim: row.claim,
          evidence: evidence.value,
          flavourFamily: GENERAL_FAMILY,
        });
      }
      return ok(items);
    } catch (error) {
      return errOf(error);
    }
  }

  async recordMeasurement(tx: EvalTx, m: JudgeMeasurement): Promise<Result<void>> {
    const checked = checkMeasurement(m);
    if (!checked.ok) {
      return checked;
    }
    try {
      await sql`
        INSERT INTO eval.judge_measurement (
          profile, flavour_family, measured_at, prompt_hash, model_version, model_family,
          correct, total, platt_a, platt_b, ece
        ) VALUES (
          ${m.profile}, ${m.flavourFamily}, ${m.measuredAt}::timestamptz, ${m.promptHash},
          ${m.modelVersion}, ${m.modelFamily}, ${m.correct}::int, ${m.total}::int,
          ${m.plattA}::float8, ${m.plattB}::float8, ${m.ece}::float8
        )
      `.execute(txOf(tx));
      return ok(undefined);
    } catch (error) {
      return errOf(error);
    }
  }

  async latestMeasurement(tx: EvalTx, profile: string): Promise<Result<JudgeMeasurement | null>> {
    try {
      const result = await sql<MeasurementRow>`
        SELECT profile, flavour_family, measured_at, prompt_hash, model_version, model_family,
               correct, total, platt_a, platt_b, ece
        FROM eval.judge_measurement
        WHERE profile = ${profile}
          AND flavour_family = ${GENERAL_FAMILY}
          AND prompt_hash = ${this.current.promptHash}
          AND model_version = ${this.current.modelVersion}
        ORDER BY measured_at DESC, model_family DESC
        LIMIT 1
      `.execute(txOf(tx));
      const row = result.rows[0];
      if (row === undefined) {
        return ok(null);
      }
      return ok({
        profile: row.profile,
        flavourFamily: row.flavour_family,
        measuredAt: isoOf(row.measured_at),
        promptHash: row.prompt_hash,
        modelVersion: row.model_version,
        modelFamily: row.model_family,
        correct: row.correct,
        total: row.total,
        plattA: row.platt_a,
        plattB: row.platt_b,
        ece: row.ece,
      });
    } catch (error) {
      return errOf(error);
    }
  }
}
