// SPDX-License-Identifier: Apache-2.0
/** Round arithmetic for intake questions held by the server. */

import type { IntakeQuestion } from '@ambrosio/schemas';

/** Round is derived from how many question batches the server holds, capped at the round limit. */
export function currentRound(
  questions: readonly IntakeQuestion[],
  maxQuestionsPerRound: number,
  maxRounds: number,
): number {
  const batches = Math.ceil(questions.length / Math.max(1, maxQuestionsPerRound));
  return Math.min(Math.max(batches, 1), Math.max(1, maxRounds));
}

/** Questions of the current round plus every earlier blocking question still open. */
export function visibleQuestions(
  questions: readonly IntakeQuestion[],
  round: number,
  maxQuestionsPerRound: number,
): readonly IntakeQuestion[] {
  const start = (round - 1) * maxQuestionsPerRound;
  const end = round * maxQuestionsPerRound;
  return questions.filter(
    (question, index) =>
      (index >= start && index < end) || (question.blocking && question.status === 'open'),
  );
}
