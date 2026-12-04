// SPDX-License-Identifier: Apache-2.0
import type { IdGenerator } from '@ambrosio/kernel';
import { describe, expect, it } from 'vitest';

import {
  buildDreamReport,
  capForMorningReview,
  chargeBudget,
  classifyRisk,
  computeDirtySet,
  DEFAULT_REVIEW_CAP_MINUTES,
  DREAM_PHASES,
  DREAM_PHASE_STATUSES,
  DREAM_PHASE_STAGE,
  deprecationProposalIfEligible,
  nextPhase,
  recordCheckpoint,
  resumeDreamRun,
  REVIEW_SECONDS_BY_CLASS,
  selectAutoApply,
  startDreamRun,
  validateDreamProposal,
  valueScore,
  type ClassifiedDreamProposal,
  type DreamProposal,
  type DreamProposalDraft,
  type DreamRunState,
  type DreamUnitMeta,
  type ScoredDreamProposal,
} from './dream';

function candidate(proposal: DreamProposal, touchesBagMetadata = false): ClassifiedDreamProposal {
  return { kind: 'proposal', proposal, touchesBagMetadata };
}

function idGen(prefix: string): IdGenerator {
  let counter = 0;
  return {
    next(): string {
      counter += 1;
      return `${prefix}-${counter}`;
    },
  };
}

function baseMeta(overrides: Partial<DreamUnitMeta> = {}): DreamUnitMeta {
  return {
    dokLevel: 1,
    touchesPolicyRule: false,
    touchesBrainLift: false,
    lastVerifiedRefresh: false,
    anchorMovedIdenticalSnippet: false,
    usageCounterUpdate: false,
    bagWeightUpdate: false,
    deterministicCodeCheck: false,
    highConfidenceLink: false,
    newBagReference: false,
    structuralChange: false,
    dok2Summary: false,
    importance: 0.5,
    usage: 0.5,
    centrality: 0.5,
    verificationRecency: 0.5,
    riskIfWrong: 0.5,
    superseded: false,
    contested: false,
    verified: true,
    summarySourcesArePrimary: true,
    bagReferenceTarget: false,
    ...overrides,
  };
}

function startedRun(watermark = 100): DreamRunState {
  const result = startDreamRun({
    watermark,
    budget: { usd: 10, minutes: 120 },
    dreamEnabled: 'on',
    newId: idGen('dr'),
  });
  if (!result.ok) {
    throw new Error('expected started run');
  }
  return result.value;
}

describe('dream phase vocabulary', () => {
  it('re-exports schema phase constants in order', () => {
    expect(DREAM_PHASES).toEqual([
      'snapshot',
      'replay',
      'integrate',
      'verify',
      'forget',
      'rehearse',
    ]);
    expect(DREAM_PHASE_STATUSES).toContain('skipped');
  });
});

describe('phase ordering and resume', () => {
  it('runs phases in order and resumes from each checkpoint without repeating finished work', () => {
    let state = startedRun(500);
    expect(nextPhase(state)).toBe('snapshot');

    for (const phase of DREAM_PHASES) {
      const checkpoint = { phase, at: phaseIndexLabel(phase) };
      const recorded = recordCheckpoint(state, phase, checkpoint);
      expect(recorded.ok).toBe(true);
      if (!recorded.ok) {
        return;
      }
      state = recorded.value;
      const resumed = resumeDreamRun(state, 500);
      expect(resumed.ok).toBe(true);
      if (!resumed.ok) {
        return;
      }
      state = resumed.value;
      if (phase !== 'rehearse') {
        expect(nextPhase(state)).toBe(DREAM_PHASES[DREAM_PHASES.indexOf(phase) + 1]);
      }
    }
    expect(nextPhase(state)).toBeNull();
  });

  it('returns conflict when resume watermark differs from the frozen run watermark', () => {
    const state = startedRun(42);
    const conflict = resumeDreamRun(state, 43);
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) {
      expect(conflict.error.code).toBe('conflict');
    }
  });
});

function phaseIndexLabel(phase: (typeof DREAM_PHASES)[number]): number {
  return DREAM_PHASES.indexOf(phase);
}

describe('computeDirtySet', () => {
  it('includes only the incremental signals listed for the snapshot phase', () => {
    const dirty = computeDirtySet({
      revisedSincePreviousWatermark: ['u1', 'noise'],
      usedInYesterdayRuns: ['u2'],
      sweepFlagged: ['u3'],
      negativeFeedback: ['u4'],
      pastReviewDate: ['u5'],
      bagReferencesUsed: ['ref:a'],
      bagReferencesContradicted: ['ref:b'],
      bagReferencesReAnchored: ['ref:c'],
    });
    expect(dirty).toEqual(['noise', 'ref:a', 'ref:b', 'ref:c', 'u1', 'u2', 'u3', 'u4', 'u5']);
  });
});

describe('budget exhaustion', () => {
  it('marks remaining phases skipped, records budget_exceeded, and still reaches rehearse', () => {
    let state = startedRun();
    const charged = chargeBudget(state, { usd: 11, minutes: 0 });
    expect(charged.ok).toBe(true);
    if (!charged.ok) {
      return;
    }
    state = charged.value;
    expect(state.reportErrorCode).toBe('budget_exceeded');
    expect(state.phaseStatuses.snapshot).toBe('skipped');
    expect(state.phaseStatuses.integrate).toBe('skipped');
    expect(state.phaseStatuses.rehearse).toBe('running');
    const reportBundle = buildDreamReport(state, [], 'on');
    expect(reportBundle.errorCode).toBe('budget_exceeded');
    expect(reportBundle.report.spent.usd).toBe(11);
    expect(nextPhase(state)).toBe('rehearse');
  });

  it('leaves rehearse running when budget is exhausted during rehearse', () => {
    let state = startedRun();
    for (const phase of DREAM_PHASES) {
      if (phase === 'rehearse') {
        break;
      }
      const recorded = recordCheckpoint(state, phase, { phase });
      if (!recorded.ok) {
        throw new Error('expected checkpoint');
      }
      state = recorded.value;
    }
    expect(state.phaseStatuses.rehearse).toBe('running');
    const charged = chargeBudget(state, { usd: 11, minutes: 0 });
    expect(charged.ok).toBe(true);
    if (!charged.ok) {
      return;
    }
    state = charged.value;
    expect(state.phaseStatuses.rehearse).toBe('running');
    expect(state.reportErrorCode).toBe('budget_exceeded');
  });
});

describe('proposal validation and classification', () => {
  it('rejects DELETE operations and proposals without evidence', () => {
    const draft: DreamProposalDraft = {
      id: 'p1',
      op: 'DELETE',
      units: ['u1'],
      evidence: ['e1'],
      confidence: 0.5,
      meta: baseMeta(),
    };
    expect(validateDreamProposal(draft, {}).ok).toBe(false);

    const noEvidence: DreamProposalDraft = {
      id: 'p2',
      op: 'UPDATE',
      units: ['u1'],
      evidence: [],
      confidence: 0.5,
      meta: baseMeta({ deterministicCodeCheck: true }),
    };
    expect(validateDreamProposal(noEvidence, {}).ok).toBe(false);
  });

  it('turns Class D content diffs into questions instead of machine-written text', () => {
    const classified = classifyRisk(
      {
        id: 'p-d',
        op: 'UPDATE',
        units: ['policy-unit'],
        diff: 'must never bypass approval',
        evidence: ['slack:1'],
        confidence: 0.9,
        meta: baseMeta({ touchesPolicyRule: true }),
      },
      { 'policy-unit': 200 },
    );
    expect(classified.ok).toBe(true);
    if (classified.ok) {
      expect(classified.value.kind).toBe('question');
    }
  });

  it('maps metadata refreshes to Class A when there is no content diff', () => {
    const classified = classifyRisk(
      {
        id: 'p-a',
        op: 'UPDATE',
        units: ['u-meta'],
        evidence: ['anchor unchanged'],
        confidence: 0.95,
        meta: baseMeta({ lastVerifiedRefresh: true }),
      },
      {},
    );
    expect(classified.ok).toBe(true);
    if (!classified.ok || classified.value.kind !== 'proposal') {
      throw new Error('expected a classified proposal');
    }
    expect(classified.value.proposal.riskClass).toBe('A');
    expect(classified.value.touchesBagMetadata).toBe(false);
  });

  it('flags bag-reference metadata proposals during classification', () => {
    const classified = classifyRisk(
      {
        id: 'p-bag',
        op: 'NOOP',
        units: ['ref:a'],
        evidence: ['weight drift'],
        confidence: 0.95,
        meta: baseMeta({ bagWeightUpdate: true, bagReferenceTarget: true }),
      },
      {},
    );
    if (!classified.ok || classified.value.kind !== 'proposal') {
      throw new Error('expected a classified proposal');
    }
    expect(classified.value.proposal.riskClass).toBe('A');
    expect(classified.value.touchesBagMetadata).toBe(true);
  });

  it('does not classify MERGE with metadata flags as Class A', () => {
    const classified = classifyRisk(
      {
        id: 'p-merge-meta',
        op: 'MERGE',
        units: ['u1', 'u2'],
        evidence: ['usage tick'],
        confidence: 0.9,
        meta: baseMeta({ usageCounterUpdate: true }),
      },
      {},
    );
    if (!classified.ok || classified.value.kind !== 'proposal') {
      throw new Error('expected a classified proposal');
    }
    expect(classified.value.proposal.riskClass).toBe('C');
  });

  it('rejects whole-unit rewrites and allows small diffs', () => {
    const body = 'abcdefghijklmnopqrstuvwxyz';
    const wholeRewrite = validateDreamProposal(
      {
        id: 'p-whole',
        op: 'UPDATE',
        units: ['u-body'],
        diff: `-${body}`,
        evidence: ['ev'],
        confidence: 0.8,
        meta: baseMeta(),
      },
      { 'u-body': body.length },
    );
    expect(wholeRewrite.ok).toBe(false);
    if (!wholeRewrite.ok) {
      expect(wholeRewrite.error.code).toBe('validation_failed');
    }

    const small = validateDreamProposal(
      {
        id: 'p-small',
        op: 'UPDATE',
        units: ['u-body'],
        diff: '-abc\n+abcd',
        evidence: ['ev'],
        confidence: 0.8,
        meta: baseMeta(),
      },
      { 'u-body': body.length },
    );
    expect(small.ok).toBe(true);
  });

  it('rejects content updates when the current unit body length is missing', () => {
    const draft: DreamProposalDraft = {
      id: 'p-unknown-length',
      op: 'UPDATE',
      units: ['u-unknown'],
      diff: '-everything',
      evidence: ['ev'],
      confidence: 0.8,
      meta: baseMeta(),
    };
    const validated = validateDreamProposal(draft, {});
    expect(validated.ok).toBe(false);
    if (!validated.ok) {
      expect(validated.error.code).toBe('validation_failed');
    }
    const zeroLength = validateDreamProposal(draft, { 'u-unknown': 0 });
    expect(zeroLength.ok).toBe(false);
    const classified = classifyRisk(draft, {});
    expect(classified.ok).toBe(false);
  });

  it('rejects DOK2 summaries that cite only other summaries', () => {
    const invalid = validateDreamProposal(
      {
        id: 'p-dok2',
        op: 'UPDATE',
        units: ['u-sum'],
        evidence: ['ev'],
        confidence: 0.7,
        meta: baseMeta({ dok2Summary: true, summarySourcesArePrimary: false }),
      },
      {},
    );
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) {
      expect(invalid.error.code).toBe('validation_failed');
    }
  });

  it('maps deterministic DOK1 updates to Class B and generic updates to Class B default', () => {
    const classB = classifyRisk(
      {
        id: 'p-b',
        op: 'UPDATE',
        units: ['u-fact'],
        diff: 'tiny',
        evidence: ['lint'],
        confidence: 0.85,
        meta: baseMeta({ deterministicCodeCheck: true }),
      },
      { 'u-fact': 100 },
    );
    if (!classB.ok || classB.value.kind !== 'proposal') {
      throw new Error('expected a classified proposal');
    }
    expect(classB.value.proposal.riskClass).toBe('B');

    const classC = classifyRisk(
      {
        id: 'p-c',
        op: 'MERGE',
        units: ['u1', 'u2'],
        evidence: ['ev'],
        confidence: 0.7,
        meta: baseMeta(),
      },
      {},
    );
    if (!classC.ok || classC.value.kind !== 'proposal') {
      throw new Error('expected a classified proposal');
    }
    expect(classC.value.proposal.riskClass).toBe('C');
  });
});

describe('auto-apply selection', () => {
  it('returns only Class A proposals when dream toggles are on', () => {
    const proposals = [
      {
        id: 'a1',
        op: 'UPDATE' as const,
        riskClass: 'A' as const,
        units: ['u1'],
        evidence: ['ev'],
        confidence: 0.9,
      },
      {
        id: 'b1',
        op: 'LINK' as const,
        riskClass: 'B' as const,
        units: ['u2', 'u3'],
        evidence: ['ev'],
        confidence: 0.8,
      },
    ];
    const off = selectAutoApply(
      proposals.map((proposal) => candidate(proposal)),
      {
        dreamEnabled: 'on',
        dreamAutoApplyClassA: 'off',
        bagsAutoApplyMetadata: 'on',
      },
    );
    expect(off.proposals).toHaveLength(0);

    const on = selectAutoApply(
      proposals.map((proposal) => candidate(proposal)),
      {
        dreamEnabled: 'on',
        dreamAutoApplyClassA: 'on',
        bagsAutoApplyMetadata: 'on',
      },
    );
    expect(on.proposals.map((entry) => entry.id)).toEqual(['a1']);
    expect(on.reversals).toHaveLength(1);
  });

  it('does not auto-apply bag-reference Class A when bags metadata toggle is off', () => {
    const proposals = [
      {
        id: 'bag-meta',
        op: 'NOOP' as const,
        riskClass: 'A' as const,
        units: ['550e8400-e29b-41d4-a716-446655440000'],
        evidence: ['ev'],
        confidence: 0.95,
      },
    ];
    const candidates = proposals.map((proposal) => candidate(proposal, true));
    const blocked = selectAutoApply(candidates, {
      dreamEnabled: 'on',
      dreamAutoApplyClassA: 'on',
      bagsAutoApplyMetadata: 'off',
    });
    expect(blocked.proposals).toHaveLength(0);

    const allowed = selectAutoApply(candidates, {
      dreamEnabled: 'on',
      dreamAutoApplyClassA: 'on',
      bagsAutoApplyMetadata: 'on',
    });
    expect(allowed.proposals).toHaveLength(1);
  });

  it('keeps classified bag metadata proposals out of auto-apply when the bags toggle is off', () => {
    const classified = classifyRisk(
      {
        id: 'bag-weight',
        op: 'NOOP',
        units: ['ref:a'],
        evidence: ['weight drift'],
        confidence: 0.95,
        meta: baseMeta({ bagWeightUpdate: true, bagReferenceTarget: true }),
      },
      {},
    );
    if (!classified.ok || classified.value.kind !== 'proposal') {
      throw new Error('expected a classified proposal');
    }
    const blocked = selectAutoApply([classified.value], {
      dreamEnabled: 'on',
      dreamAutoApplyClassA: 'on',
      bagsAutoApplyMetadata: 'off',
    });
    expect(blocked.proposals).toHaveLength(0);
  });

  it('does not auto-apply ADD or LINK proposals even when labeled Class A', () => {
    const proposals: DreamProposal[] = [
      {
        id: 'add-a',
        op: 'ADD',
        riskClass: 'A',
        units: ['u1'],
        evidence: ['ev'],
        confidence: 0.9,
      },
      {
        id: 'link-a',
        op: 'LINK',
        riskClass: 'A',
        units: ['u1', 'u2'],
        evidence: ['ev'],
        confidence: 0.9,
      },
    ];
    const applied = selectAutoApply(
      proposals.map((proposal) => candidate(proposal)),
      {
        dreamEnabled: 'on',
        dreamAutoApplyClassA: 'on',
        bagsAutoApplyMetadata: 'on',
      },
    );
    expect(applied.proposals).toHaveLength(0);
  });

  it('does not auto-apply when dream.enabled is off', () => {
    const proposals = [
      {
        id: 'a1',
        op: 'UPDATE' as const,
        riskClass: 'A' as const,
        units: ['u1'],
        evidence: ['ev'],
        confidence: 0.9,
      },
    ];
    const off = selectAutoApply(
      proposals.map((proposal) => candidate(proposal)),
      {
        dreamEnabled: 'off',
        dreamAutoApplyClassA: 'on',
        bagsAutoApplyMetadata: 'on',
      },
    );
    expect(off.proposals).toHaveLength(0);
  });

  it('does not auto-apply MERGE proposals even when labeled Class A', () => {
    const proposals = [
      {
        id: 'bad-a',
        op: 'MERGE' as const,
        riskClass: 'A' as const,
        units: ['u1', 'u2'],
        evidence: ['ev'],
        confidence: 0.9,
      },
    ];
    const applied = selectAutoApply(
      proposals.map((proposal) => candidate(proposal)),
      {
        dreamEnabled: 'on',
        dreamAutoApplyClassA: 'on',
        bagsAutoApplyMetadata: 'on',
      },
    );
    expect(applied.proposals).toHaveLength(0);
  });

  it('does not auto-apply in shadow mode even for Class A', () => {
    const proposals = [
      {
        id: 'a1',
        op: 'UPDATE' as const,
        riskClass: 'A' as const,
        units: ['u1'],
        evidence: ['ev'],
        confidence: 0.9,
      },
    ];
    const shadow = selectAutoApply(
      proposals.map((proposal) => candidate(proposal)),
      {
        dreamEnabled: 'shadow',
        dreamAutoApplyClassA: 'on',
        bagsAutoApplyMetadata: 'on',
      },
    );
    expect(shadow.proposals).toHaveLength(0);
  });
});

describe('shadow report and morning review cap', () => {
  it('hides proposals in shadow mode and defers lower-value items beyond the cap', () => {
    const state = startedRun();
    const bundle = buildDreamReport(
      state,
      [
        {
          id: 'c1',
          op: 'MERGE',
          riskClass: 'C',
          units: ['u1', 'u2'],
          evidence: ['ev'],
          confidence: 0.7,
        },
      ],
      'shadow',
    );
    expect(bundle.shadow).toBe(true);
    expect(bundle.proposalsHiddenFromInbox).toBe(true);

    const scored: ScoredDreamProposal[] = [
      {
        proposal: {
          id: 'high',
          op: 'UPDATE',
          riskClass: 'B',
          units: ['u-high'],
          evidence: ['ev'],
          confidence: 0.8,
        },
        reviewValue: 0.9,
      },
      {
        proposal: {
          id: 'low',
          op: 'MERGE',
          riskClass: 'C',
          units: ['u-a', 'u-b'],
          evidence: ['ev'],
          confidence: 0.7,
        },
        reviewValue: 0.1,
      },
    ];
    const capSeconds = REVIEW_SECONDS_BY_CLASS.B + REVIEW_SECONDS_BY_CLASS.C;
    const capMinutes = Math.ceil(capSeconds / 60);
    const capped = capForMorningReview(scored, capMinutes - 1);
    expect(capped.included).toHaveLength(1);
    expect(capped.included[0]?.proposal.id).toBe('high');
    expect(capped.deferred).toBe(1);

    const reportWithDeferred = buildDreamReport(
      state,
      capped.included.map((e) => e.proposal),
      'on',
      capped.deferred,
    );
    expect(reportWithDeferred.report.deferred).toBe(1);
  });

  it('uses a fifteen-minute morning review cap by default', () => {
    expect(DEFAULT_REVIEW_CAP_MINUTES).toBe(15);
    const scored: ScoredDreamProposal[] = Array.from({ length: 10 }, (_, index) => ({
      proposal: {
        id: `c${index}`,
        op: 'MERGE',
        riskClass: 'C',
        units: ['u-a', 'u-b'],
        evidence: ['ev'],
        confidence: 0.7,
      },
      reviewValue: 1 - index / 10,
    }));
    const capped = capForMorningReview(scored);
    const allowed = Math.floor((15 * 60) / REVIEW_SECONDS_BY_CLASS.C);
    expect(capped.included).toHaveLength(allowed);
    expect(capped.deferred).toBe(10 - allowed);
  });
});

describe('recordCheckpoint guards', () => {
  it('returns conflict when recording a phase that already finished', () => {
    let state = startedRun();
    const first = recordCheckpoint(state, 'snapshot', { at: 1 });
    expect(first.ok).toBe(true);
    if (!first.ok) {
      return;
    }
    state = first.value;
    const again = recordCheckpoint(state, 'snapshot', { at: 2 });
    expect(again.ok).toBe(false);
    if (!again.ok) {
      expect(again.error.code).toBe('conflict');
    }
  });
});

describe('value score and deprecation', () => {
  it('never proposes hard deletion and only deprecates low-value eligible units', () => {
    const meta = baseMeta({
      importance: 0,
      usage: 0,
      centrality: 0,
      verificationRecency: 0,
      riskIfWrong: 1,
      superseded: true,
      verified: false,
    });
    expect(valueScore(meta)).toBeLessThan(0.25);
    const proposal = deprecationProposalIfEligible('u-old', meta, idGen('pp'));
    expect(proposal?.op).toBe('DEPRECATE');
    expect(proposal?.riskClass).toBe('C');
  });
});

describe('startDreamRun toggle guard', () => {
  it('returns toggle_off when dream.enabled is off', () => {
    const result = startDreamRun({
      watermark: 1,
      budget: { usd: 1, minutes: 1 },
      dreamEnabled: 'off',
      newId: idGen('dr'),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe('toggle_off');
    }
  });
});

describe('DREAM_PHASE_STAGE', () => {
  it('maps every phase to a stage from one to seven', () => {
    for (const phase of DREAM_PHASES) {
      const stage = DREAM_PHASE_STAGE[phase];
      expect(stage).toBeGreaterThanOrEqual(1);
      expect(stage).toBeLessThanOrEqual(7);
    }
  });
});
