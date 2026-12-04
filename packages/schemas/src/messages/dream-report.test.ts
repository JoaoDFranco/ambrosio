// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';

import {
  DREAM_PHASES,
  DREAM_PHASE_STATUSES,
  DREAM_PROPOSAL_OPS,
  DREAM_RISK_CLASSES,
  DreamProposal,
  DreamRunReport,
} from './dream-report';

const exampleReport = {
  dreamRun: 'dr_2026_10_28',
  watermark: 18342,
  budget: { usd: 0, minutes: 120 },
  spent: { usd: 0, minutes: 54 },
  phases: {
    snapshot: 'done',
    replay: 'done',
    integrate: 'done',
    verify: 'done',
    forget: 'done',
    rehearse: 'done',
  },
  proposals: [
    {
      id: 'pp_1',
      op: 'MERGE',
      riskClass: 'C',
      units: ['ku_a', 'ku_b'],
      diff: '...',
      evidence: ['evidence-span'],
      confidence: 0.82,
    },
  ],
  deferred: 12,
};

describe('dream-report', () => {
  it('accepts the example dream run report', () => {
    expect(Value.Check(DreamRunReport, exampleReport)).toBe(true);
  });

  it('rejects proposals with confidence above 1 or empty evidence', () => {
    const proposal = exampleReport.proposals[0];
    expect(Value.Check(DreamProposal, { ...proposal, confidence: 1.2 })).toBe(false);
    expect(Value.Check(DreamProposal, { ...proposal, evidence: [] })).toBe(false);
  });

  it('exports dream phase vocabulary for downstream reuse', () => {
    expect(DREAM_PHASES).toHaveLength(6);
    expect(DREAM_PHASE_STATUSES).toContain('skipped');
    expect(DREAM_PROPOSAL_OPS).toContain('MERGE');
    expect(DREAM_RISK_CLASSES).toEqual(['A', 'B', 'C', 'D']);
  });
});
