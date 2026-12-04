// SPDX-License-Identifier: Apache-2.0
// Colleague review brief defaults, merge order and explicit human triggers.

import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';
import type { ColleagueReviewBrief as SchemaColleagueReviewBrief } from '@ambrosio/schemas';

export type ColleagueReviewBrief = SchemaColleagueReviewBrief;

export type ColleagueReviewBriefInput = Partial<ColleagueReviewBrief>;

export const DEFAULT_BRIEF_DEPTH = 'standard' as const;
export const DEFAULT_TONE = 'direct' as const;
export const DEFAULT_COMMENT_BUDGET = 5 as const;
/** Default chosen: inline comment cap per review when the brief omits a budget. */
export const MAX_COMMENT_BUDGET = 10 as const;
export const DEFAULT_EXECUTION = 'off' as const;

export const REVIEW_TRIGGERS = [
  'review_requested_view',
  'watching_view',
  'pasted_url',
  'cli',
] as const;
export type ReviewTrigger = (typeof REVIEW_TRIGGERS)[number];

const DEFAULT_BRIEF: ColleagueReviewBrief = {
  focus: [],
  depth: DEFAULT_BRIEF_DEPTH,
  tone: DEFAULT_TONE,
  commentBudget: DEFAULT_COMMENT_BUDGET,
  execution: DEFAULT_EXECUTION,
};

function isReviewTrigger(value: string): value is ReviewTrigger {
  return (REVIEW_TRIGGERS as readonly string[]).includes(value);
}

/** Validates comment budget and tone; zero or out-of-range budgets fail closed. */
export function validateBrief(brief: ColleagueReviewBrief): Result<ColleagueReviewBrief, AppError> {
  if (brief.tone.trim().length === 0) {
    return err(appError('validation_failed', 'brief tone must be non-empty'));
  }
  if (brief.commentBudget < 1 || brief.commentBudget > MAX_COMMENT_BUDGET) {
    return err(
      appError(
        'validation_failed',
        `comment budget must be between 1 and ${String(MAX_COMMENT_BUDGET)}`,
      ),
    );
  }
  return ok(brief);
}

/** Merges global, repository and explicit layers; later layers override earlier ones. */
export function resolveBrief(
  globalDefaults: ColleagueReviewBriefInput = {},
  repoDefaults: ColleagueReviewBriefInput = {},
  explicit: ColleagueReviewBriefInput = {},
): Result<ColleagueReviewBrief, AppError> {
  const merged: ColleagueReviewBrief = {
    ...DEFAULT_BRIEF,
    ...globalDefaults,
    ...repoDefaults,
    ...explicit,
    focus: explicit.focus ?? repoDefaults.focus ?? globalDefaults.focus ?? DEFAULT_BRIEF.focus,
  };
  return validateBrief(merged);
}

export type ColleagueReviewRequest = {
  readonly trigger: ReviewTrigger;
  readonly repo: string;
  readonly number: number;
  readonly headSha: string;
  readonly brief: ColleagueReviewBrief;
};

export type CreateColleagueReviewRequestInput = {
  readonly trigger: string;
  readonly repo: string;
  readonly number: number;
  readonly headSha: string;
  readonly globalBrief?: ColleagueReviewBriefInput;
  readonly repoBrief?: ColleagueReviewBriefInput;
  readonly explicitBrief?: ColleagueReviewBriefInput;
};

/** Starts a colleague review only from an explicit human trigger; never automatic. */
export function createColleagueReviewRequest(
  input: CreateColleagueReviewRequestInput,
): Result<ColleagueReviewRequest, AppError> {
  if (!isReviewTrigger(input.trigger)) {
    return err(appError('validation_failed', 'colleague review requires an explicit trigger'));
  }
  const briefResult = resolveBrief(input.globalBrief, input.repoBrief, input.explicitBrief ?? {});
  if (!briefResult.ok) {
    return briefResult;
  }
  if (input.repo.trim().length === 0) {
    return err(appError('validation_failed', 'repository is required'));
  }
  if (input.number < 1) {
    return err(appError('validation_failed', 'pull request number must be positive'));
  }
  if (input.headSha.trim().length === 0) {
    return err(appError('validation_failed', 'head SHA is required'));
  }
  return ok({
    trigger: input.trigger,
    repo: input.repo,
    number: input.number,
    headSha: input.headSha,
    brief: briefResult.value,
  });
}
