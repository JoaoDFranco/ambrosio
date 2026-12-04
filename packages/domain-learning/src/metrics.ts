// SPDX-License-Identifier: Apache-2.0
// Local learning metrics: definitions and pure computation from aggregate counts.

import { appError, err, ok, type AppError, type Result } from '@ambrosio/kernel';
import { REVIEW_DIMENSIONS, type ReviewDimension } from '@ambrosio/schemas';

export const LEARNING_METRIC_KEYS = [
  'dor_first_try_share',
  'review_rounds_per_pr',
  'ai_finding_acceptance_share',
  'false_positive_rate_per_lens',
  'claims_with_references_share',
  'unit_proposal_acceptance_rate',
  'stale_unit_count',
  'knowledge_gaps_opened',
  'knowledge_gaps_closed',
] as const;

export type LearningMetricKey = (typeof LEARNING_METRIC_KEYS)[number];

export type LearningMetricUnit = 'ratio' | 'count' | 'mean';

export type LearningMetricDefinition = {
  readonly key: LearningMetricKey;
  readonly label: string;
  readonly unit: LearningMetricUnit;
  readonly formula: string;
};

export const LEARNING_METRIC_DEFINITIONS: Readonly<
  Record<LearningMetricKey, LearningMetricDefinition>
> = {
  dor_first_try_share: {
    key: 'dor_first_try_share',
    label: 'Definition of Ready first-try pass share',
    unit: 'ratio',
    formula: 'dorPassedFirstTry / dorTotalTickets',
  },
  review_rounds_per_pr: {
    key: 'review_rounds_per_pr',
    label: 'Review rounds per pull request',
    unit: 'mean',
    formula: 'totalReviewRounds / pullRequestCount',
  },
  ai_finding_acceptance_share: {
    key: 'ai_finding_acceptance_share',
    label: 'Share of AI findings accepted',
    unit: 'ratio',
    formula: 'aiFindingsAccepted / aiFindingsWithVerdict',
  },
  false_positive_rate_per_lens: {
    key: 'false_positive_rate_per_lens',
    label: 'False-positive rate by review lens',
    unit: 'ratio',
    formula: 'falsePositiveDismissedByLens[d] / findingsWithVerdictByLens[d] per dimension d',
  },
  claims_with_references_share: {
    key: 'claims_with_references_share',
    label: 'Share of claims backed by references',
    unit: 'ratio',
    formula: 'claimsWithReferences / claimsTotal',
  },
  unit_proposal_acceptance_rate: {
    key: 'unit_proposal_acceptance_rate',
    label: 'Knowledge unit proposal acceptance rate',
    unit: 'ratio',
    formula: 'unitProposalsAccepted / unitProposalsDecided',
  },
  stale_unit_count: {
    key: 'stale_unit_count',
    label: 'Stale knowledge units',
    unit: 'count',
    formula: 'staleUnitCount',
  },
  knowledge_gaps_opened: {
    key: 'knowledge_gaps_opened',
    label: 'Knowledge gaps opened',
    unit: 'count',
    formula: 'knowledgeGapsOpened',
  },
  knowledge_gaps_closed: {
    key: 'knowledge_gaps_closed',
    label: 'Knowledge gaps closed',
    unit: 'count',
    formula: 'knowledgeGapsClosed',
  },
};

export type LensFindingCounts = {
  readonly falsePositiveDismissed: number;
  readonly findingsWithVerdict: number;
};

export type LearningMetricCounts = {
  readonly dorPassedFirstTry: number;
  readonly dorTotalTickets: number;
  readonly totalReviewRounds: number;
  readonly pullRequestCount: number;
  readonly aiFindingsAccepted: number;
  readonly aiFindingsWithVerdict: number;
  readonly findingsByLens: Readonly<Partial<Record<ReviewDimension, LensFindingCounts>>>;
  readonly claimsWithReferences: number;
  readonly claimsTotal: number;
  readonly unitProposalsAccepted: number;
  readonly unitProposalsDecided: number;
  readonly staleUnitCount: number;
  readonly knowledgeGapsOpened: number;
  readonly knowledgeGapsClosed: number;
};

export type LearningMetrics = {
  readonly dor_first_try_share: number | null;
  readonly review_rounds_per_pr: number | null;
  readonly ai_finding_acceptance_share: number | null;
  readonly false_positive_rate_per_lens: Readonly<Partial<Record<ReviewDimension, number | null>>>;
  readonly claims_with_references_share: number | null;
  readonly unit_proposal_acceptance_rate: number | null;
  readonly stale_unit_count: number;
  readonly knowledge_gaps_opened: number;
  readonly knowledge_gaps_closed: number;
};

function ratio(numerator: number, denominator: number): number | null {
  if (denominator === 0) {
    return null;
  }
  return numerator / denominator;
}

function isNonNegativeInteger(value: number): boolean {
  return Number.isInteger(value) && value >= 0;
}

function validateCounts(counts: LearningMetricCounts): Result<void, AppError> {
  const scalarFields: readonly (keyof LearningMetricCounts)[] = [
    'dorPassedFirstTry',
    'dorTotalTickets',
    'totalReviewRounds',
    'pullRequestCount',
    'aiFindingsAccepted',
    'aiFindingsWithVerdict',
    'claimsWithReferences',
    'claimsTotal',
    'unitProposalsAccepted',
    'unitProposalsDecided',
    'staleUnitCount',
    'knowledgeGapsOpened',
    'knowledgeGapsClosed',
  ];
  for (const field of scalarFields) {
    const value = counts[field];
    if (typeof value !== 'number' || !isNonNegativeInteger(value)) {
      return err(appError('validation_failed', `count ${field} must be a non-negative integer`));
    }
  }
  if (counts.dorPassedFirstTry > counts.dorTotalTickets) {
    return err(appError('validation_failed', 'dor passed count cannot exceed dor total'));
  }
  if (counts.aiFindingsAccepted > counts.aiFindingsWithVerdict) {
    return err(
      appError('validation_failed', 'accepted findings cannot exceed findings with verdict'),
    );
  }
  if (counts.claimsWithReferences > counts.claimsTotal) {
    return err(appError('validation_failed', 'claims with references cannot exceed claims total'));
  }
  if (counts.unitProposalsAccepted > counts.unitProposalsDecided) {
    return err(
      appError('validation_failed', 'accepted unit proposals cannot exceed decided unit proposals'),
    );
  }
  for (const key of Object.keys(counts.findingsByLens)) {
    if (!(REVIEW_DIMENSIONS as readonly string[]).includes(key)) {
      return err(
        appError('validation_failed', `unknown review dimension in findingsByLens: ${key}`),
      );
    }
  }
  for (const dimension of REVIEW_DIMENSIONS) {
    const lensCounts = counts.findingsByLens[dimension];
    if (lensCounts === undefined) {
      continue;
    }
    if (
      !isNonNegativeInteger(lensCounts.falsePositiveDismissed) ||
      !isNonNegativeInteger(lensCounts.findingsWithVerdict)
    ) {
      return err(
        appError('validation_failed', `lens counts for ${dimension} must be non-negative integers`),
      );
    }
    if (lensCounts.falsePositiveDismissed > lensCounts.findingsWithVerdict) {
      return err(
        appError(
          'validation_failed',
          `false positives cannot exceed verdict count for ${dimension}`,
        ),
      );
    }
  }
  return ok(undefined);
}

function computeFalsePositiveRates(
  findingsByLens: Readonly<Partial<Record<ReviewDimension, LensFindingCounts>>>,
): Readonly<Partial<Record<ReviewDimension, number | null>>> {
  const rates: Partial<Record<ReviewDimension, number | null>> = {};
  for (const dimension of REVIEW_DIMENSIONS) {
    const lensCounts = findingsByLens[dimension];
    if (lensCounts === undefined) {
      continue;
    }
    rates[dimension] = ratio(lensCounts.falsePositiveDismissed, lensCounts.findingsWithVerdict);
  }
  return rates;
}

/** Computes all local learning metrics from named aggregate counts. */
export function computeLearningMetrics(
  counts: LearningMetricCounts,
): Result<LearningMetrics, AppError> {
  const validated = validateCounts(counts);
  if (!validated.ok) {
    return validated;
  }

  return ok({
    dor_first_try_share: ratio(counts.dorPassedFirstTry, counts.dorTotalTickets),
    review_rounds_per_pr: ratio(counts.totalReviewRounds, counts.pullRequestCount),
    ai_finding_acceptance_share: ratio(counts.aiFindingsAccepted, counts.aiFindingsWithVerdict),
    false_positive_rate_per_lens: computeFalsePositiveRates(counts.findingsByLens),
    claims_with_references_share: ratio(counts.claimsWithReferences, counts.claimsTotal),
    unit_proposal_acceptance_rate: ratio(counts.unitProposalsAccepted, counts.unitProposalsDecided),
    stale_unit_count: counts.staleUnitCount,
    knowledge_gaps_opened: counts.knowledgeGapsOpened,
    knowledge_gaps_closed: counts.knowledgeGapsClosed,
  });
}
