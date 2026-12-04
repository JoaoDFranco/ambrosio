// SPDX-License-Identifier: Apache-2.0
// Claim conflict adjudication ladder.

import type { Iso8601 } from '@ambrosio/kernel';

import type { ClaimType } from './authority-matrix';

export type AdjudicationOutcome =
  | {
      readonly kind: 'deterministic';
      readonly winner: 'claimA' | 'claimB';
    }
  | {
      readonly kind: 'code_wins';
      readonly winner: 'claimA' | 'claimB';
      readonly headSha: string;
      readonly validTo: Iso8601;
      readonly closedAtSha: string;
      readonly revisionProposal: {
        readonly statement: string;
        readonly origin: 'machine';
      };
    }
  | {
      readonly kind: 'judge_verdict';
      readonly winner: 'claimA' | 'claimB';
      readonly confidence: 'verified' | 'likely';
    }
  | { readonly kind: 'needs_judge' }
  | { readonly kind: 'needs_human'; readonly reason: string };

export type DeterministicCheckOutcome = {
  readonly claim: 'claimA' | 'claimB';
  readonly passed: boolean;
};

export type JudgeVerdict = {
  readonly modelClass: string;
  readonly winner: 'claimA' | 'claimB' | null;
  readonly confidence: 'verified' | 'likely' | 'low';
};

export type AdjudicationClaim = {
  readonly id: 'claimA' | 'claimB';
  readonly claimType: ClaimType;
  readonly dok: 1 | 2 | 3 | 4 | null;
  readonly normative: boolean;
  readonly statement: string;
};

export type CodeHeadCheck = {
  readonly sha: string;
  readonly passed: boolean;
};

export type AdjudicationInput = {
  readonly headSha: string;
  readonly headChangedAt: Iso8601;
  readonly claimA: AdjudicationClaim;
  readonly claimB: AdjudicationClaim;
  readonly highImpact: boolean;
  readonly deterministicChecks: readonly DeterministicCheckOutcome[];
  readonly codeHeadCheck: CodeHeadCheck | null;
  readonly codeBehaviourWinner: 'claimA' | 'claimB' | null;
  readonly judgeVerdicts: readonly JudgeVerdict[];
  readonly lowConfidenceVerdict: boolean;
};

function isHumanOnlyClaim(claim: AdjudicationClaim): boolean {
  if (claim.claimType === 'opinion') {
    return true;
  }
  if (claim.normative) {
    return true;
  }
  if (claim.dok === 3 || claim.dok === 4) {
    return true;
  }
  return false;
}

function deterministicWinner(
  checks: readonly DeterministicCheckOutcome[],
): 'claimA' | 'claimB' | null {
  const passedA = checks.some((check) => check.claim === 'claimA' && check.passed);
  const passedB = checks.some((check) => check.claim === 'claimB' && check.passed);
  if (passedA && !passedB) {
    return 'claimA';
  }
  if (passedB && !passedA) {
    return 'claimB';
  }
  return null;
}

/** Weakest confidence across verdicts, so one `likely` verdict caps a pair at `likely`. */
function weakestConfidence(verdicts: readonly JudgeVerdict[]): 'verified' | 'likely' {
  return verdicts.some((verdict) => verdict.confidence === 'likely') ? 'likely' : 'verified';
}

/**
 * Settles recorded judge verdicts. Any low-confidence verdict, any verdict without a winner and
 * any split between verdicts goes to a human, because the judges have already run and asking
 * again would not change the answer.
 */
function adjudicateJudgeVerdicts(
  verdicts: readonly JudgeVerdict[],
  highImpact: boolean,
): AdjudicationOutcome {
  if (verdicts.length === 0) {
    return { kind: 'needs_judge' };
  }
  if (highImpact) {
    if (verdicts.length < 2) {
      return { kind: 'needs_judge' };
    }
    const modelClasses = new Set(verdicts.map((verdict) => verdict.modelClass));
    if (modelClasses.size < 2) {
      return {
        kind: 'needs_human',
        reason: 'high-impact adjudication requires judges from distinct model classes',
      };
    }
  }
  if (verdicts.some((verdict) => verdict.confidence === 'low')) {
    return { kind: 'needs_human', reason: 'judge confidence too low' };
  }
  const winners = verdicts.map((verdict) => verdict.winner);
  const winner = winners[0] ?? null;
  if (winner === null || winners.some((candidate) => candidate === null)) {
    return { kind: 'needs_human', reason: 'a judge returned no winner' };
  }
  if (winners.some((candidate) => candidate !== winner)) {
    return {
      kind: 'needs_human',
      reason: highImpact
        ? 'high-impact judges on different model classes disagree'
        : 'judge verdicts disagree',
    };
  }
  return { kind: 'judge_verdict', winner, confidence: weakestConfidence(verdicts) };
}

/**
 * Runs the adjudication ladder for paired conflicting claims.
 *
 * Order: opinion, normative or deep-knowledge claims go to a human; then a passing
 * deterministic check wins; then code at HEAD wins for code-behaviour conflicts; only after
 * those rungs does a caller-set low-confidence flag escalate to a human, so it can never
 * override a check that already decided the conflict. Remaining conflicts are settled by judge
 * verdicts. High-impact units need two agreeing verdicts from distinct model classes; the
 * human rung applies when judges disagree, are not distinct, or are not confident.
 */
export function adjudicate(input: AdjudicationInput): AdjudicationOutcome {
  if (input.claimA.claimType === 'opinion' || input.claimB.claimType === 'opinion') {
    return { kind: 'needs_human', reason: 'opinion claims are human-only' };
  }
  if (isHumanOnlyClaim(input.claimA) || isHumanOnlyClaim(input.claimB)) {
    return { kind: 'needs_human', reason: 'normative or high-depth content requires a human' };
  }

  const deterministic = deterministicWinner(input.deterministicChecks);
  if (deterministic !== null) {
    return { kind: 'deterministic', winner: deterministic };
  }

  const codeBehaviour =
    input.claimA.claimType === 'code-behaviour' || input.claimB.claimType === 'code-behaviour';
  if (
    codeBehaviour &&
    input.codeHeadCheck !== null &&
    input.codeHeadCheck.passed &&
    input.codeHeadCheck.sha === input.headSha &&
    input.codeBehaviourWinner !== null
  ) {
    return {
      kind: 'code_wins',
      winner: input.codeBehaviourWinner,
      headSha: input.headSha,
      validTo: input.headChangedAt,
      closedAtSha: input.headSha,
      revisionProposal: {
        statement:
          input.codeBehaviourWinner === 'claimA' ? input.claimA.statement : input.claimB.statement,
        origin: 'machine',
      },
    };
  }

  if (input.lowConfidenceVerdict) {
    return { kind: 'needs_human', reason: 'judge confidence too low' };
  }

  return adjudicateJudgeVerdicts(input.judgeVerdicts, input.highImpact);
}
