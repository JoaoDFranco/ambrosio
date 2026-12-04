// SPDX-License-Identifier: Apache-2.0
// Learning eligibility from colleague reviews without profiling people.

import { appError, err, ok, type AppError, type Iso8601, type Result } from '@ambrosio/kernel';

export const LEARNING_REVERT_WINDOW_DAYS = 7 as const;
export const LEARNING_MAX_CANDIDATES_PER_PR = 3 as const;

export type LearningCandidateKind = 'exemplar' | 'convention' | 'counter_example';

export type LearningLayer = 'team' | 'personal';

export type LearningOrigin = 'human' | 'machine';

export type LearningCandidate = {
  readonly kind: LearningCandidateKind;
  readonly layer: LearningLayer;
  readonly origin: LearningOrigin;
  readonly repo: string;
  readonly path: string;
  readonly mergeSha: string;
  readonly pullRequestRef: string;
  readonly hunkId: string;
};

export type LearningNoteInput = {
  readonly scope: 'finding' | 'hunk' | 'pull_request';
  readonly onOwnPullRequest: boolean;
};

export type LearningTriageInput = {
  readonly onOwnPullRequest: boolean;
};

export type CodeHunkInput = {
  readonly id: string;
  readonly path: string;
  readonly flaggedByReviewer: boolean;
};

export type ColleagueCodeLearningInput = {
  readonly authoredByMe: boolean;
  readonly merged: boolean;
  readonly mergeSha: string;
  readonly mergedAt: Iso8601;
  readonly now: Iso8601;
  readonly reverted: boolean;
  readonly fromColleagueCodeToggleOn: boolean;
  readonly repo: string;
  readonly pullRequestRef: string;
  readonly hunks: readonly CodeHunkInput[];
  readonly reviewerNoteCounterExampleHunkIds: ReadonlySet<string>;
};

export type LearningEligibilityInput = {
  readonly note?: LearningNoteInput;
  readonly triage?: LearningTriageInput;
  readonly colleagueCode?: ColleagueCodeLearningInput;
};

export type LearningEligibilityResult = {
  readonly humanSignals: boolean;
  readonly codeCandidates: readonly LearningCandidate[];
};

function daysBetween(start: Iso8601, end: Iso8601): number | null {
  const startMs = Date.parse(start);
  const endMs = Date.parse(end);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) {
    return null;
  }
  return Math.floor((endMs - startMs) / (24 * 60 * 60 * 1000));
}

function noteEligible(note: LearningNoteInput): boolean {
  return note.scope === 'finding' || note.scope === 'hunk' || note.scope === 'pull_request';
}

function triageEligible(): boolean {
  return true;
}

function buildCodeCandidates(input: ColleagueCodeLearningInput): readonly LearningCandidate[] {
  if (input.authoredByMe) {
    return [];
  }
  if (!input.merged || input.reverted) {
    return [];
  }
  if (!input.fromColleagueCodeToggleOn) {
    return [];
  }
  const daysSinceMerge = daysBetween(input.mergedAt, input.now);
  if (daysSinceMerge === null || daysSinceMerge < LEARNING_REVERT_WINDOW_DAYS) {
    return [];
  }
  const candidates: LearningCandidate[] = [];
  let machineCount = 0;
  for (const hunk of input.hunks) {
    if (hunk.flaggedByReviewer) {
      if (input.reviewerNoteCounterExampleHunkIds.has(hunk.id)) {
        candidates.push({
          kind: 'counter_example',
          layer: 'team',
          origin: 'human',
          repo: input.repo,
          path: hunk.path,
          mergeSha: input.mergeSha,
          pullRequestRef: input.pullRequestRef,
          hunkId: hunk.id,
        });
      }
      continue;
    }
    if (machineCount >= LEARNING_MAX_CANDIDATES_PER_PR) {
      continue;
    }
    const kind: LearningCandidateKind = machineCount % 2 === 0 ? 'exemplar' : 'convention';
    candidates.push({
      kind,
      layer: 'team',
      origin: 'machine',
      repo: input.repo,
      path: hunk.path,
      mergeSha: input.mergeSha,
      pullRequestRef: input.pullRequestRef,
      hunkId: hunk.id,
    });
    machineCount += 1;
  }
  return candidates;
}

/** Evaluates learning signals: notes and triage always; code only under colleague-code rules. */
export function evaluateLearningEligibility(
  input: LearningEligibilityInput,
): Result<LearningEligibilityResult, AppError> {
  let humanSignals = false;
  if (input.note !== undefined && noteEligible(input.note)) {
    humanSignals = true;
  }
  if (input.triage !== undefined && triageEligible()) {
    humanSignals = true;
  }
  const codeCandidates =
    input.colleagueCode !== undefined ? buildCodeCandidates(input.colleagueCode) : [];
  return ok({ humanSignals, codeCandidates });
}

/** Withdraws machine candidates when a merged pull request is reverted. */
export function withdrawOnRevert(
  candidates: readonly LearningCandidate[],
  revertedPullRequestRef: string,
): readonly LearningCandidate[] {
  return candidates.filter(
    (candidate) =>
      candidate.pullRequestRef !== revertedPullRequestRef || candidate.origin !== 'machine',
  );
}

export function assertNoPersonFields(
  candidate: LearningCandidate,
): Result<LearningCandidate, AppError> {
  const record = candidate as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (/author|person|user|score/i.test(key)) {
      return err(appError('validation_failed', 'learning candidates must not name people'));
    }
  }
  return ok(candidate);
}
