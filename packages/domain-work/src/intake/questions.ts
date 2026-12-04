// SPDX-License-Identifier: Apache-2.0
// Intake question validation, round planning and lifecycle transitions.

import { appError, err, ok, toIso, type AppError, type Clock, type Result } from '@ambrosio/kernel';

export const QUESTION_AUDIENCES = ['me', 'reporter', 'owner', 'other'] as const;
export type QuestionAudience = (typeof QUESTION_AUDIENCES)[number];

export const QUESTION_CHANNELS = ['console', 'ticket_comment', 'slack_outbox'] as const;
export type QuestionChannel = (typeof QUESTION_CHANNELS)[number];

export const QUESTION_STATUSES = ['open', 'sent', 'answered', 'assumed', 'withdrawn'] as const;
export type QuestionStatus = (typeof QUESTION_STATUSES)[number];

export const BLOCKING_TOPICS = [
  'scope',
  'acceptance_criteria',
  'ownership',
  'conflicting_instructions',
  'someone_else_working',
] as const;
export type BlockingTopic = (typeof BLOCKING_TOPICS)[number];

export const MAX_QUESTIONS_PER_ROUND = 7;
export const MAX_ROUNDS = 2;

export type IntakeQuestion = {
  readonly intakeRunId: string;
  readonly id: string;
  readonly text: string;
  readonly why: string;
  readonly checkedRefs: readonly string[];
  readonly options: readonly string[];
  readonly assumption: string | null;
  readonly blocking: boolean;
  readonly audience: QuestionAudience;
  readonly channel: QuestionChannel;
  readonly status: QuestionStatus;
  readonly answer: string | null;
  readonly answeredBy: string | null;
  readonly answeredAt: string | null;
};

export type QuestionTopic = BlockingTopic | 'hygiene';

export type IntakeQuestionCandidate = IntakeQuestion & {
  readonly impact: number;
  readonly topic: QuestionTopic;
};

export type PlanQuestionRoundOptions = {
  readonly round: number;
  readonly maxPerRound?: number;
  readonly maxRounds?: number;
};

export type PlanQuestionRoundResult = {
  readonly questions: readonly IntakeQuestion[];
  readonly recommendation?: 'spike_or_conversation';
};

export type DontKnowOutcome =
  | { readonly kind: 'accept_assumption' }
  | { readonly kind: 'retarget'; readonly audience: QuestionAudience };

const ACTIVE_STATUSES: ReadonlySet<QuestionStatus> = new Set(['open', 'sent']);

function nonEmptyString(value: string): boolean {
  return value.trim().length > 0;
}

function assumptionRequired(question: Pick<IntakeQuestion, 'blocking' | 'audience'>): boolean {
  if (question.blocking && question.audience !== 'me') {
    return false;
  }
  return true;
}

export function validateQuestion(question: IntakeQuestion): Result<IntakeQuestion, AppError> {
  if (!nonEmptyString(question.text) || !nonEmptyString(question.why)) {
    return err(appError('validation_failed', 'question text and why must be non-empty'));
  }
  if (question.checkedRefs.length === 0) {
    return err(appError('validation_failed', 'question must list checked refs'));
  }
  if (question.options.length === 0) {
    return err(appError('validation_failed', 'question must list options'));
  }
  if (
    assumptionRequired(question) &&
    (question.assumption === null || !nonEmptyString(question.assumption))
  ) {
    return err(appError('validation_failed', 'question must include a default assumption'));
  }
  return ok(question);
}

function compareCandidates(left: IntakeQuestionCandidate, right: IntakeQuestionCandidate): number {
  if (left.blocking !== right.blocking) {
    return left.blocking ? -1 : 1;
  }
  if (left.impact !== right.impact) {
    return right.impact - left.impact;
  }
  return left.id.localeCompare(right.id);
}

export function planQuestionRound(
  candidates: readonly IntakeQuestionCandidate[],
  options: PlanQuestionRoundOptions,
): PlanQuestionRoundResult {
  const maxPerRound = options.maxPerRound ?? MAX_QUESTIONS_PER_ROUND;
  const maxRounds = options.maxRounds ?? MAX_ROUNDS;
  if (options.round > maxRounds) {
    return { questions: [], recommendation: 'spike_or_conversation' };
  }
  const sorted = [...candidates].sort(compareCandidates);
  return { questions: sorted.slice(0, maxPerRound) };
}

export function answerQuestion(
  question: IntakeQuestion,
  input: { readonly answer: string; readonly answeredBy: string; readonly clock: Clock },
): Result<IntakeQuestion, AppError> {
  if (!ACTIVE_STATUSES.has(question.status)) {
    return err(appError('conflict', 'question is not open for an answer'));
  }
  if (!nonEmptyString(input.answer)) {
    return err(appError('validation_failed', 'answer must be non-empty'));
  }
  const answeredAt = toIso(input.clock.now());
  return ok({
    ...question,
    status: 'answered',
    answer: input.answer,
    answeredBy: input.answeredBy,
    answeredAt,
  });
}

export function acceptAssumption(question: IntakeQuestion): Result<IntakeQuestion, AppError> {
  if (!ACTIVE_STATUSES.has(question.status)) {
    return err(appError('conflict', 'question is not open for accepting an assumption'));
  }
  if (question.assumption === null || !nonEmptyString(question.assumption)) {
    return err(appError('validation_failed', 'question has no assumption to accept'));
  }
  return ok({
    ...question,
    status: 'assumed',
    answer: question.assumption,
    answeredBy: null,
    answeredAt: null,
  });
}

export function answerDontKnow(
  question: IntakeQuestion,
  input: { readonly outcome: DontKnowOutcome; readonly answeredBy: string; readonly clock: Clock },
): Result<IntakeQuestion, AppError> {
  if (!ACTIVE_STATUSES.has(question.status)) {
    return err(appError('conflict', 'question is not open for a dont-know answer'));
  }
  const answeredAt = toIso(input.clock.now());
  const base = {
    ...question,
    answer: "I don't know",
    answeredBy: input.answeredBy,
    answeredAt,
  };
  if (input.outcome.kind === 'accept_assumption') {
    if (question.assumption === null || !nonEmptyString(question.assumption)) {
      return err(appError('validation_failed', 'question has no assumption to accept'));
    }
    return ok({
      ...base,
      status: 'assumed',
      answer: question.assumption,
    });
  }
  if (input.outcome.audience === question.audience) {
    return err(appError('validation_failed', 'retarget requires a different audience'));
  }
  return ok({
    ...base,
    status: 'open',
    audience: input.outcome.audience,
  });
}

export function withdrawQuestion(question: IntakeQuestion): Result<IntakeQuestion, AppError> {
  if (!ACTIVE_STATUSES.has(question.status)) {
    return err(appError('conflict', 'question is not open for withdrawal'));
  }
  return ok({ ...question, status: 'withdrawn' });
}

export function markSent(
  question: IntakeQuestion,
  externalQuestionsEnabled: boolean,
): Result<IntakeQuestion, AppError> {
  if (!externalQuestionsEnabled) {
    return err(appError('toggle_off', 'external intake questions are disabled'));
  }
  if (question.audience === 'me') {
    return err(appError('validation_failed', 'console questions for me are not sent externally'));
  }
  if (question.channel !== 'ticket_comment' && question.channel !== 'slack_outbox') {
    return err(
      appError('validation_failed', 'only ticket comments and Slack outbox channels are sent'),
    );
  }
  if (!ACTIVE_STATUSES.has(question.status)) {
    return err(appError('conflict', 'question is not open to mark sent'));
  }
  return ok({ ...question, status: 'sent' });
}

export function hasOpenBlockingQuestions(questions: readonly IntakeQuestion[]): boolean {
  return questions.some(
    (question) => question.blocking && (question.status === 'open' || question.status === 'sent'),
  );
}

export function isBlockingTopic(topic: string): topic is BlockingTopic {
  return (BLOCKING_TOPICS as readonly string[]).includes(topic);
}
