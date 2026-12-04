// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { adjudicate, type AdjudicationInput } from './adjudication';

const baseClaim = {
  dok: 1 as const,
  normative: false,
  statement: 'statement',
};

function input(overrides: Partial<AdjudicationInput>): AdjudicationInput {
  return {
    headSha: 'head111',
    headChangedAt: '2026-03-01T00:00:00.000Z',
    claimA: { id: 'claimA', claimType: 'code-behaviour', ...baseClaim, statement: 'A' },
    claimB: { id: 'claimB', claimType: 'code-behaviour', ...baseClaim, statement: 'B' },
    highImpact: false,
    deterministicChecks: [],
    codeHeadCheck: null,
    codeBehaviourWinner: null,
    judgeVerdicts: [],
    lowConfidenceVerdict: false,
    ...overrides,
  };
}

describe('adjudicate', () => {
  it('closes the losing validity window when code at HEAD wins with a recorded SHA check', () => {
    const outcome = adjudicate(
      input({
        codeHeadCheck: { sha: 'head111', passed: true },
        codeBehaviourWinner: 'claimB',
      }),
    );
    expect(outcome.kind).toBe('code_wins');
    if (outcome.kind === 'code_wins') {
      expect(outcome.closedAtSha).toBe('head111');
      expect(outcome.validTo).toBe('2026-03-01T00:00:00.000Z');
      expect(outcome.revisionProposal.origin).toBe('machine');
    }
  });

  it('escalates opinion and normative claims to a human without running checks', () => {
    const opinion = adjudicate(
      input({
        claimA: { id: 'claimA', claimType: 'opinion', dok: 4, normative: false, statement: 'A' },
        deterministicChecks: [{ claim: 'claimA', passed: true }],
        codeHeadCheck: { sha: 'head111', passed: true },
        codeBehaviourWinner: 'claimA',
      }),
    );
    expect(opinion).toEqual({ kind: 'needs_human', reason: 'opinion claims are human-only' });

    const normative = adjudicate(
      input({
        claimA: {
          id: 'claimA',
          claimType: 'process-policy',
          dok: 1,
          normative: true,
          statement: 'A',
        },
        deterministicChecks: [{ claim: 'claimA', passed: true }],
      }),
    );
    expect(normative.kind).toBe('needs_human');
  });

  it('returns needs_human when high-impact judges on different model classes disagree', () => {
    const outcome = adjudicate(
      input({
        highImpact: true,
        judgeVerdicts: [
          { modelClass: 'fast', winner: 'claimA', confidence: 'likely' },
          { modelClass: 'slow', winner: 'claimB', confidence: 'likely' },
        ],
      }),
    );
    expect(outcome).toEqual({
      kind: 'needs_human',
      reason: 'high-impact judges on different model classes disagree',
    });
  });

  it('returns needs_judge for high-impact units with only one judge verdict', () => {
    const outcome = adjudicate(
      input({
        highImpact: true,
        judgeVerdicts: [{ modelClass: 'fast', winner: 'claimA', confidence: 'likely' }],
      }),
    );
    expect(outcome).toEqual({ kind: 'needs_judge' });
  });

  it('returns needs_human when high-impact judges share the same model class', () => {
    const outcome = adjudicate(
      input({
        highImpact: true,
        judgeVerdicts: [
          { modelClass: 'fast', winner: 'claimA', confidence: 'likely' },
          { modelClass: 'fast', winner: 'claimA', confidence: 'likely' },
        ],
      }),
    );
    expect(outcome).toEqual({
      kind: 'needs_human',
      reason: 'high-impact adjudication requires judges from distinct model classes',
    });
  });

  it('allows agreeing judges from distinct classes on high-impact units', () => {
    const outcome = adjudicate(
      input({
        highImpact: true,
        judgeVerdicts: [
          { modelClass: 'fast', winner: 'claimB', confidence: 'verified' },
          { modelClass: 'slow', winner: 'claimB', confidence: 'likely' },
        ],
      }),
    );
    expect(outcome).toEqual({ kind: 'judge_verdict', winner: 'claimB', confidence: 'likely' });
  });

  it('returns needs_judge when no ladder step decides the conflict', () => {
    expect(adjudicate(input({}))).toEqual({ kind: 'needs_judge' });
  });

  it('prefers a deterministic check winner over judge verdicts', () => {
    const outcome = adjudicate(
      input({
        deterministicChecks: [{ claim: 'claimA', passed: true }],
        judgeVerdicts: [{ modelClass: 'fast', winner: 'claimB', confidence: 'verified' }],
      }),
    );
    expect(outcome).toEqual({ kind: 'deterministic', winner: 'claimA' });
  });

  it('reports a judge win as a judge verdict with the weakest confidence', () => {
    const outcome = adjudicate(
      input({ judgeVerdicts: [{ modelClass: 'fast', winner: 'claimA', confidence: 'verified' }] }),
    );
    expect(outcome).toEqual({ kind: 'judge_verdict', winner: 'claimA', confidence: 'verified' });
  });

  it('returns needs_human when any judge verdict is low confidence, not only the first', () => {
    const outcome = adjudicate(
      input({
        judgeVerdicts: [
          { modelClass: 'fast', winner: 'claimA', confidence: 'likely' },
          { modelClass: 'slow', winner: 'claimA', confidence: 'low' },
        ],
      }),
    );
    expect(outcome).toEqual({ kind: 'needs_human', reason: 'judge confidence too low' });
  });

  it('returns needs_human when a high-impact judge returns no winner', () => {
    const outcome = adjudicate(
      input({
        highImpact: true,
        judgeVerdicts: [
          { modelClass: 'fast', winner: 'claimA', confidence: 'likely' },
          { modelClass: 'slow', winner: null, confidence: 'likely' },
        ],
      }),
    );
    expect(outcome.kind).toBe('needs_human');
  });

  it('returns needs_human when a lone judge returns no winner', () => {
    const outcome = adjudicate(
      input({ judgeVerdicts: [{ modelClass: 'fast', winner: null, confidence: 'likely' }] }),
    );
    expect(outcome.kind).toBe('needs_human');
  });

  it('returns needs_human when verdicts split on a non-high-impact unit', () => {
    const outcome = adjudicate(
      input({
        judgeVerdicts: [
          { modelClass: 'fast', winner: 'claimA', confidence: 'likely' },
          { modelClass: 'fast', winner: 'claimB', confidence: 'likely' },
        ],
      }),
    );
    expect(outcome).toEqual({ kind: 'needs_human', reason: 'judge verdicts disagree' });
  });

  it('lets a deterministic check or code at HEAD decide before the low-confidence flag', () => {
    expect(
      adjudicate(
        input({
          lowConfidenceVerdict: true,
          deterministicChecks: [{ claim: 'claimA', passed: true }],
        }),
      ),
    ).toEqual({ kind: 'deterministic', winner: 'claimA' });
    expect(
      adjudicate(
        input({
          lowConfidenceVerdict: true,
          codeHeadCheck: { sha: 'head111', passed: true },
          codeBehaviourWinner: 'claimB',
        }),
      ).kind,
    ).toBe('code_wins');
    expect(adjudicate(input({ lowConfidenceVerdict: true }))).toEqual({
      kind: 'needs_human',
      reason: 'judge confidence too low',
    });
  });
});
