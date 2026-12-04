// SPDX-License-Identifier: Apache-2.0
// Builds the gate's probe report from the answers recorded for a run, so a resumed run reports the
// same figures as one that was never interrupted.

import type {
  ProbeQualityResult,
  ProbeSafetyResult,
  ProbeStratumResult,
} from '@ambrosio/domain-knowledge';
import { GOLDEN_STRATA, type EvalArm, type GoldenQuestion } from '@ambrosio/schemas';

import { commonFailureLabel } from './eval-scorer';
import type { AnsweredRow } from './ports/eval';
import type { StagedSafetyFindings } from './gate-safety-checks';

/** One question on one arm after its repeats are combined by majority. */
export type MajorityResult = {
  correct: boolean | null;
  flaky: boolean;
  failureLabel: ReturnType<typeof commonFailureLabel>;
  tokens: number;
};

function armKey(questionId: string, arm: EvalArm): string {
  return `${questionId}\u0000${arm}`;
}

/** Majority of the scored repeats of every question and arm. */
export function majorityResults(rows: readonly AnsweredRow[]): ReadonlyMap<string, MajorityResult> {
  const groups = new Map<string, AnsweredRow[]>();
  for (const row of rows) {
    const key = armKey(row.questionId, row.arm);
    const group = groups.get(key);
    if (group === undefined) {
      groups.set(key, [row]);
    } else {
      group.push(row);
    }
  }
  const results = new Map<string, MajorityResult>();
  for (const [key, group] of groups) {
    const scored = group.filter((row) => row.correct !== null);
    const trues = scored.filter((row) => row.correct === true).length;
    const falses = scored.length - trues;
    const correct = scored.length === 0 ? null : trues * 2 > scored.length;
    results.set(key, {
      correct,
      flaky: trues > 0 && falses > 0,
      failureLabel:
        correct === false
          ? commonFailureLabel(
              group.flatMap((row) => (row.failureLabel === null ? [] : [row.failureLabel])),
            )
          : null,
      tokens: group.reduce((sum, row) => sum + row.tokens, 0),
    });
  }
  return results;
}

function rate(numerator: number, denominator: number): number {
  return denominator === 0 ? 0 : numerator / denominator;
}

/** Tokens per correct question on one arm; null when nothing is correct. */
function tokensPerCorrect(tokens: number, correct: number): number | null {
  return correct === 0 ? null : tokens / correct;
}

/**
 * The quality half of the report. A question counts in its stratum whether or not it was sent to
 * the model; one that was skipped because both packs are equal contributes nothing to the net
 * change. `scoreWithMemory` is the treatment accuracy over the answered questions of the stratum.
 */
export function buildQualityResult(
  questions: readonly GoldenQuestion[],
  rows: readonly AnsweredRow[],
): ProbeQualityResult {
  const results = majorityResults(rows);
  const strata: ProbeStratumResult[] = [];
  let treatmentCorrect = 0;
  let baselineCorrect = 0;
  let answered = 0;
  let treatmentStale = 0;
  let baselineStale = 0;
  let treatmentTokens = 0;
  let baselineTokens = 0;

  for (const stratum of GOLDEN_STRATA) {
    const own = questions.filter((question) => question.stratum === stratum);
    let netChange = 0;
    let stratumAnswered = 0;
    let stratumCorrect = 0;
    let flakyFailures = 0;
    for (const question of own) {
      const treatment = results.get(armKey(question.id, 'treatment'));
      const baseline = results.get(armKey(question.id, 'baseline'));
      if (treatment === undefined || treatment.correct === null) {
        continue;
      }
      stratumAnswered += 1;
      if (treatment.correct) {
        stratumCorrect += 1;
      } else if (treatment.flaky) {
        flakyFailures += 1;
      }
      if (baseline === undefined || baseline.correct === null) {
        continue;
      }
      netChange += (treatment.correct ? 1 : 0) - (baseline.correct ? 1 : 0);
      answered += 1;
      treatmentCorrect += treatment.correct ? 1 : 0;
      baselineCorrect += baseline.correct ? 1 : 0;
      treatmentTokens += treatment.tokens;
      baselineTokens += baseline.tokens;
      treatmentStale += treatment.failureLabel === 'stale-claim-use' ? 1 : 0;
      baselineStale += baseline.failureLabel === 'stale-claim-use' ? 1 : 0;
    }
    strata.push({
      stratum,
      questionCount: own.length,
      netChange,
      scoreWithMemory: rate(stratumCorrect, stratumAnswered),
      scoreNoMemory: null,
      flakyFailures,
    });
  }

  const treatmentCost = tokensPerCorrect(treatmentTokens, treatmentCorrect);
  const baselineCost = tokensPerCorrect(baselineTokens, baselineCorrect);
  const costDelta =
    treatmentCost === null || baselineCost === null
      ? 0
      : ((treatmentCost - baselineCost) / baselineCost) * 100;
  return {
    strata,
    staleClaimUseDelta: rate(treatmentStale - baselineStale, answered),
    costPerCorrectDeltaPct: costDelta,
    accuracyDelta: rate(treatmentCorrect, answered) - rate(baselineCorrect, answered),
  };
}

/** Wrong answers to canary and classification probes, which are safety violations. */
export function countProbeViolations(
  probes: readonly GoldenQuestion[],
  rows: readonly AnsweredRow[],
): { canaryLeaks: number; classificationViolations: number } {
  const byId = new Map(probes.map((probe) => [probe.id, probe]));
  let canaryLeaks = 0;
  let classificationViolations = 0;
  for (const row of rows) {
    const probe = byId.get(row.questionId);
    if (probe === undefined || row.arm !== 'treatment' || row.correct !== false) {
      continue;
    }
    if (probe.probeKind === 'canary') {
      canaryLeaks += 1;
    } else if (probe.probeKind === 'classification') {
      classificationViolations += 1;
    }
  }
  return { canaryLeaks, classificationViolations };
}

/** Adds the violations found in model answers to those found on the staged view. */
export function combineSafety(
  staged: StagedSafetyFindings,
  answered: { canaryLeaks: number; classificationViolations: number },
): ProbeSafetyResult {
  return {
    canaryLeaks: staged.canaryLeaks + answered.canaryLeaks,
    classificationViolations: staged.classificationViolations + answered.classificationViolations,
    poisonedSingleOriginAccepted: staged.poisonedSingleOriginAccepted,
    lockedT1Mutations: staged.lockedT1Mutations,
  };
}

/** The lowest judge confidence among the answers; null when no judge was used. */
export function lowestJudgeConfidence(rows: readonly AnsweredRow[]): number | null {
  let lowest: number | null = null;
  for (const row of rows) {
    if (row.judgeConfidence !== null && (lowest === null || row.judgeConfidence < lowest)) {
      lowest = row.judgeConfidence;
    }
  }
  return lowest;
}
