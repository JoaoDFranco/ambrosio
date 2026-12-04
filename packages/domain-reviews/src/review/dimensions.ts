// SPDX-License-Identifier: Apache-2.0
// Review dimension registry and comment-class proposal targets.

import { assertNever, appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';

export const REVIEW_DIMENSIONS = [
  {
    key: 'ticket-conformance',
    question: 'Does the diff satisfy each acceptance criterion, and nothing else?',
    checker: 'both',
    evidenceRequired: 'Each criterion mapped to code or tests, and out-of-scope changes listed',
  },
  {
    key: 'correctness',
    question: 'Are there logic errors, broken edge cases, or race conditions?',
    checker: 'lens',
    evidenceRequired: 'A concrete failing scenario',
  },
  {
    key: 'behaviour-preservation',
    question:
      'Does anything change outside the flag or scope: legacy paths, events from before the flag, metric definitions?',
    checker: 'lens',
    evidenceRequired: 'The affected path and the rule',
  },
  {
    key: 'tests-fidelity',
    question:
      'Do tests cover the criteria through the production path, without mocking the boundary under test? Are there flaky patterns?',
    checker: 'both',
    evidenceRequired: 'Test names and the boundary each one exercises',
  },
  {
    key: 'error-handling',
    question: 'Are failures surfaced, and fail-closed where required?',
    checker: 'lens',
    evidenceRequired: 'The swallowed or misrouted failure',
  },
  {
    key: 'security-privacy',
    question: 'Secrets, PII, authorization, injection, dependency risks',
    checker: 'both',
    evidenceRequired: 'The vulnerable flow',
  },
  {
    key: 'data-migrations',
    question: 'Schema changes, backfills, idempotency, reversibility',
    checker: 'both',
    evidenceRequired: 'The migration and its rollback',
  },
  {
    key: 'performance',
    question: 'Missing indexes, row counts, request volume, timeouts, connection pools',
    checker: 'lens',
    evidenceRequired: 'The query or endpoint, with an estimate',
  },
  {
    key: 'rollout-flags',
    question:
      'Is the change contained (flag, org list, per-project rollout for hot paths), and is there a cleanup plan?',
    checker: 'both',
    evidenceRequired: 'The flag and the rollout plan',
  },
  {
    key: 'conventions-taste',
    question: 'Repo rules, language idioms, taste rubric',
    checker: 'lens',
    evidenceRequired: 'The rule broken',
  },
  {
    key: 'design-maintainability',
    question: 'Boundaries, duplication, simpler alternatives',
    checker: 'lens',
    evidenceRequired: 'The simpler design',
  },
  {
    key: 'docs-sync',
    question:
      'Are AGENTS.md, CLAUDE.md, `.cursor/rules`, and docs updated when conventions change? Is the PR body right for its tier?',
    checker: 'both',
    evidenceRequired: 'The missing file or section',
  },
  {
    key: 'observability',
    question: 'Signals for new endpoints, queries, consumers, or flags',
    checker: 'deterministic',
    evidenceRequired: 'Not applicable in V1.0',
  },
  {
    key: 'policy-compliance',
    question: 'Does the change comply with each rule in the run policy bundle?',
    checker: 'deterministic',
    evidenceRequired: 'The violated rule and the affected change',
  },
] as const;

export type ReviewDimensionKey = (typeof REVIEW_DIMENSIONS)[number]['key'];

export type CheckerKind = 'deterministic' | 'lens' | 'both';

export type ReviewDimensionEntry = {
  readonly key: ReviewDimensionKey;
  readonly question: string;
  readonly checker: CheckerKind;
  readonly evidenceRequired: string;
};

const dimensionByKey: Readonly<Record<ReviewDimensionKey, ReviewDimensionEntry>> =
  REVIEW_DIMENSIONS.reduce(
    (accumulator, entry) => {
      accumulator[entry.key] = entry;
      return accumulator;
    },
    {} as Record<ReviewDimensionKey, ReviewDimensionEntry>,
  );

/** Returns metadata for a known review dimension key. */
export function getDimension(key: string): Result<ReviewDimensionEntry, AppError> {
  if (!(key in dimensionByKey)) {
    return err(appError('not_found', `unknown review dimension ${key}`));
  }
  return ok(dimensionByKey[key as ReviewDimensionKey]);
}

export const COMMENT_CLASSES = [
  'one_off_fix',
  'repo_convention',
  'domain_knowledge',
  'personal_taste',
  'ticket_ambiguity',
  'reviewer_false_positive',
] as const;

export type CommentClass = (typeof COMMENT_CLASSES)[number];

export type ProposalTarget =
  | { readonly kind: 'none' }
  | {
      readonly kind: 'repo_guidance';
      readonly path: '.cursor/rules/review-learnings.mdc';
      readonly prNumber: number;
    }
  | { readonly kind: 'brain_unit' }
  | { readonly kind: 'personal_layer_bag' }
  | { readonly kind: 'flavour_or_ticket_writer' }
  | { readonly kind: 'reviewer_evaluation_case' };

/** Maps a classified review comment to where a learning proposal should land. */
export function proposalTargetFor(
  cls: CommentClass,
  context: { readonly prNumber: number },
): ProposalTarget {
  switch (cls) {
    case 'one_off_fix':
      return { kind: 'none' };
    case 'repo_convention':
      return {
        kind: 'repo_guidance',
        path: '.cursor/rules/review-learnings.mdc',
        prNumber: context.prNumber,
      };
    case 'domain_knowledge':
      return { kind: 'brain_unit' };
    case 'personal_taste':
      return { kind: 'personal_layer_bag' };
    case 'ticket_ambiguity':
      return { kind: 'flavour_or_ticket_writer' };
    case 'reviewer_false_positive':
      return { kind: 'reviewer_evaluation_case' };
    default:
      return assertNever(cls);
  }
}
