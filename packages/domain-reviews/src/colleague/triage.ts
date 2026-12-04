// SPDX-License-Identifier: Apache-2.0
// Triage decisions on colleague review findings and deduplication against existing threads.

import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';
import type { FindingSeverity } from '@ambrosio/schemas';

export const TRIAGE_DECISIONS = ['post', 'edit', 'private', 'drop'] as const;
export type TriageDecision = (typeof TRIAGE_DECISIONS)[number];

export type TriageDisposition = TriageDecision | 'already_raised';

export type ColleagueTriageFinding = {
  readonly id: string;
  readonly severity: FindingSeverity;
  readonly path: string;
  readonly line: number;
  readonly disposition?: TriageDisposition;
  readonly note?: string;
};

export type ExistingReviewComment = {
  readonly path: string;
  readonly line: number;
  readonly authorKind: 'human' | 'bot';
};

function locationsMatch(finding: ColleagueTriageFinding, comment: ExistingReviewComment): boolean {
  return finding.path === comment.path && finding.line === comment.line;
}

function isInlineDecision(decision: TriageDecision): boolean {
  return decision === 'post' || decision === 'edit';
}

function countsTowardBudget(finding: ColleagueTriageFinding, decision: TriageDecision): boolean {
  if (!isInlineDecision(decision)) {
    return false;
  }
  return finding.severity !== 'nit';
}

/** Marks findings that a person or bot already raised; they are shown, never posted again. */
export function markAlreadyRaised(
  findings: readonly ColleagueTriageFinding[],
  existingComments: readonly ExistingReviewComment[],
): readonly ColleagueTriageFinding[] {
  return findings.map((finding) => {
    const raised = existingComments.some((comment) => locationsMatch(finding, comment));
    if (!raised) {
      return finding;
    }
    return {
      ...finding,
      disposition: 'already_raised',
    };
  });
}

export type TriageFindingOptions = {
  readonly commentBudget: number;
  readonly inlineCount: number;
  readonly note?: string;
};

/** Applies a triage decision; inline post and edit respect the comment budget (nits exempt). */
export function triageFinding(
  finding: ColleagueTriageFinding,
  decision: TriageDecision,
  options: TriageFindingOptions,
): Result<ColleagueTriageFinding, AppError> {
  if (finding.disposition === 'already_raised') {
    return err(appError('conflict', 'finding already raised on the pull request'));
  }
  if (countsTowardBudget(finding, decision) && options.inlineCount >= options.commentBudget) {
    return err(appError('budget_exceeded', 'inline comment budget exceeded'));
  }
  const note = options.note?.trim();
  return ok({
    ...finding,
    disposition: decision,
    ...(note !== undefined && note.length > 0 ? { note } : {}),
  });
}

/** Counts inline post and edit decisions that consume the comment budget. */
export function countInlineTriageDecisions(findings: readonly ColleagueTriageFinding[]): number {
  let count = 0;
  for (const finding of findings) {
    if (finding.disposition === 'post' || finding.disposition === 'edit') {
      if (finding.severity !== 'nit') {
        count += 1;
      }
    }
  }
  return count;
}

/** Findings triaged as nits are batched into the review summary, not inline comments. */
export function nitFindingsForSummary(
  findings: readonly ColleagueTriageFinding[],
): readonly ColleagueTriageFinding[] {
  return findings.filter(
    (finding) =>
      finding.severity === 'nit' &&
      (finding.disposition === 'post' || finding.disposition === 'edit'),
  );
}
