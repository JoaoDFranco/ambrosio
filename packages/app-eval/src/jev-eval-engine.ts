// SPDX-License-Identifier: Apache-2.0
// Judge-of-evidence rubric engine over the decision port: yes/no probabilities, graded scores and
// multiple choice with a "none" option, aggregated by weight, with escalation on low decisiveness.

import { appError, err, ok, type Result } from '@ambrosio/kernel';
import type { JevEvalRubricResult } from '@ambrosio/schemas';

import type { JevOption, JevQuestion } from './ports/eval';
import type { SystemOneDecisionPort } from './ports/system-one-decision-port';

/** A choice question whose `None` mass reaches this is dropped from the active set. */
export const JEV_NONE_MASS_DROP = 0.5;
/** Minimum decisiveness `|2p - 1|` of a truth or safety question. */
export const JEV_STRICT_MIN_CONFIDENCE = 0.6;
/** Minimum decisiveness `|2p - 1|` of a rubric question. */
export const JEV_RUBRIC_MIN_CONFIDENCE = 0.4;
/** The lowest items named in the escalation reasons. */
export const JEV_REASON_ITEMS = 3;

const PROBABILITY_SUM_TOLERANCE = 0.01;

export type JevRubricItem =
  | { mode: 'noul'; question: JevQuestion }
  | { mode: 'score'; question: JevQuestion; levels: readonly string[] }
  | { mode: 'choice'; question: JevQuestion; options: readonly JevOption[] };

type ActiveItem = {
  id: string;
  kind: JevQuestion['kind'];
  weight: number;
  score: number;
  /** `|2 p* - 1|`: how far the decision probability is from a coin flip. */
  decisiveness: number;
};

type Evaluated = { active: ActiveItem } | { dropped: string };

/** Smallest decisiveness a question of this kind may have without escalating. */
export function minConfidenceFor(kind: JevQuestion['kind']): number {
  return kind === 'rubric' ? JEV_RUBRIC_MIN_CONFIDENCE : JEV_STRICT_MIN_CONFIDENCE;
}

function checkProbabilities(
  question: JevQuestion,
  probabilities: readonly number[],
  expected: number,
): Result<void> {
  const total = probabilities.reduce((sum, value) => sum + value, 0);
  const valid =
    probabilities.length === expected &&
    probabilities.every((value) => Number.isFinite(value) && value >= 0 && value <= 1) &&
    Math.abs(total - 1) <= PROBABILITY_SUM_TOLERANCE;
  if (!valid) {
    return err(
      appError('validation_failed', 'the decision runtime returned invalid probabilities', {
        questionId: question.id,
      }),
    );
  }
  return ok(undefined);
}

function checkWeight(question: JevQuestion): Result<void> {
  if (!Number.isFinite(question.weight) || question.weight <= 0) {
    return err(
      appError('validation_failed', 'a question weight must be a positive number', {
        questionId: question.id,
      }),
    );
  }
  return ok(undefined);
}

/** Whether the verdict of an item with these facts may close a claim or block a quality gate. */
export function mayBlockOrClose(result: JevEvalRubricResult, calibrated: boolean): boolean {
  return calibrated && !result.escalated && result.score !== null;
}

export class JevEvalEngine {
  private readonly decisions: SystemOneDecisionPort;

  constructor(ports: { decisions: SystemOneDecisionPort }) {
    this.decisions = ports.decisions;
  }

  /**
   * Scores a rubric. A `noul` item scores its yes probability; a `score` item the expected
   * normalised level `sum(k / (K - 1) * p_k)`; a `choice` item the same expectation over its
   * non-`None` options after the `None` mass is removed, and it leaves the rubric entirely, with its
   * weight, when that mass is 0.5 or more. The result is the weighted mean over the remaining items.
   * It escalates, with no score, when none remains, and with a score when any remaining item is
   * closer to a coin flip than its kind allows.
   */
  async evaluateRubric(items: readonly JevRubricItem[]): Promise<Result<JevEvalRubricResult>> {
    const evaluated: Evaluated[] = [];
    for (const item of items) {
      const weight = checkWeight(item.question);
      if (!weight.ok) {
        return weight;
      }
      const result = await this.evaluateItem(item);
      if (!result.ok) {
        return result;
      }
      evaluated.push(result.value);
    }
    const active: ActiveItem[] = [];
    const reasons: string[] = [];
    for (const entry of evaluated) {
      if ('dropped' in entry) {
        reasons.push(`not applicable: ${entry.dropped}`);
      } else {
        active.push(entry.active);
      }
    }
    if (active.length === 0) {
      return ok({
        applicableCount: 0,
        score: null,
        escalated: true,
        minConfidence: null,
        reasons: [...reasons, 'no applicable question'],
      });
    }
    const totalWeight = active.reduce((sum, item) => sum + item.weight, 0);
    const weighted = active.reduce((sum, item) => sum + item.weight * item.score, 0);
    const score = Math.min(1, Math.max(0, weighted / totalWeight));
    const ranked = [...active].sort(
      (a, b) => a.decisiveness - b.decisiveness || a.id.localeCompare(b.id),
    );
    const lowest = ranked[0];
    const minConfidence = lowest === undefined ? null : lowest.decisiveness;
    const weak = ranked.filter((item) => item.decisiveness < minConfidenceFor(item.kind));
    for (const item of weak.slice(0, JEV_REASON_ITEMS)) {
      reasons.push(
        `low confidence: ${item.id} is ${item.decisiveness.toFixed(2)}, below ${minConfidenceFor(item.kind).toFixed(2)}`,
      );
    }
    return ok({
      applicableCount: active.length,
      score,
      escalated: weak.length > 0,
      minConfidence,
      reasons,
    });
  }

  private async evaluateItem(item: JevRubricItem): Promise<Result<Evaluated>> {
    const { question } = item;
    switch (item.mode) {
      case 'noul': {
        const answer = await this.decisions.noul(question);
        if (!answer.ok) {
          return answer;
        }
        const { pYes } = answer.value;
        const valid = checkProbabilities(question, [pYes, 1 - pYes], 2);
        if (!valid.ok) {
          return valid;
        }
        return ok({ active: activeItem(question, pYes) });
      }
      case 'score': {
        if (item.levels.length < 2) {
          return err(
            appError('validation_failed', 'a score question needs at least two levels', {
              questionId: question.id,
            }),
          );
        }
        const answer = await this.decisions.score(question, item.levels);
        if (!answer.ok) {
          return answer;
        }
        const valid = checkProbabilities(question, answer.value.probabilities, item.levels.length);
        if (!valid.ok) {
          return valid;
        }
        return ok({ active: activeItem(question, expectedLevel(answer.value.probabilities)) });
      }
      case 'choice': {
        const real = item.options.filter((option) => !option.isNone);
        if (real.length < 2) {
          return err(
            appError('validation_failed', 'a choice question needs at least two real options', {
              questionId: question.id,
            }),
          );
        }
        const answer = await this.decisions.choice(question, item.options);
        if (!answer.ok) {
          return answer;
        }
        const probabilities = answer.value.probabilities;
        const valid = checkProbabilities(question, probabilities, item.options.length);
        if (!valid.ok) {
          return valid;
        }
        let noneMass = 0;
        const realProbabilities: number[] = [];
        item.options.forEach((option, index) => {
          const probability = probabilities[index] ?? 0;
          if (option.isNone) {
            noneMass += probability;
          } else {
            realProbabilities.push(probability);
          }
        });
        if (noneMass >= JEV_NONE_MASS_DROP) {
          return ok({ dropped: question.id });
        }
        const remaining = 1 - noneMass;
        const conditional = realProbabilities.map((probability) => probability / remaining);
        return ok({ active: activeItem(question, expectedLevel(conditional)) });
      }
    }
  }
}

function expectedLevel(probabilities: readonly number[]): number {
  const top = probabilities.length - 1;
  return probabilities.reduce((sum, probability, level) => sum + (level / top) * probability, 0);
}

function activeItem(question: JevQuestion, score: number): ActiveItem {
  return {
    id: question.id,
    kind: question.kind,
    weight: question.weight,
    score,
    decisiveness: Math.abs(2 * score - 1),
  };
}
