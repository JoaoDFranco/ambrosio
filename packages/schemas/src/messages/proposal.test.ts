// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';

import { PROPOSAL_KINDS, PROPOSAL_STATUSES, Proposal } from './proposal';

const evidenceSha = 'd'.repeat(40);

const skillDeltaProposal = {
  kind: 'skill_delta',
  target: 'skill:pr-writer@1.2.0',
  rationale: 'Reviewers asked for the rollback plan in 4 of the last 6 PRs.',
  evidence: [{ kind: 'finding-verdicts', refs: ['finding-1'] }],
  diff: '--- a/SKILL.md\n+++ b/SKILL.md\n',
  eval: { before: 0.71, after: 0.83, regressions: 0 },
  status: 'open',
};

describe('proposal', () => {
  it('accepts the skill_delta example and MERGE with riskClass C', () => {
    expect(Value.Check(Proposal, skillDeltaProposal)).toBe(true);
    expect(
      Value.Check(Proposal, {
        ...skillDeltaProposal,
        kind: 'ku_merge',
        op: 'MERGE',
        riskClass: 'C',
      }),
    ).toBe(true);
  });

  it('rejects status applied', () => {
    expect(Value.Check(Proposal, { ...skillDeltaProposal, status: 'applied' })).toBe(false);
  });

  it('doc_correction validates with required fields and fails when any is omitted', () => {
    const docCorrection = {
      kind: 'doc_correction',
      sourceUri: 'slab:post-123',
      contradictedQuote: 'Always omit missing outcomes.',
      evidenceSha,
      suggestedText: 'Treat missing outcomes as legacy semantics.',
      target: 'doc:analytics-guide',
      rationale: 'Quote contradicts accepted business rule.',
      evidence: [{ kind: 'ku', refs: ['acme/analytics/email/missing-pixel-outcome@r1'] }],
      status: 'open',
    };
    expect(Value.Check(Proposal, docCorrection)).toBe(true);
    expect(
      Value.Check(Proposal, { ...docCorrection, evidenceSha: `sha256:${'a'.repeat(64)}` }),
    ).toBe(false);
    expect(Value.Check(Proposal, { ...docCorrection, sourceUri: undefined })).toBe(false);
    expect(Value.Check(Proposal, { ...docCorrection, contradictedQuote: undefined })).toBe(false);
    expect(Value.Check(Proposal, { ...docCorrection, evidenceSha: undefined })).toBe(false);
    expect(Value.Check(Proposal, { ...docCorrection, suggestedText: undefined })).toBe(false);
  });

  it('exports eleven proposal kinds including doc_correction', () => {
    expect(PROPOSAL_KINDS).toHaveLength(11);
    expect(PROPOSAL_STATUSES).not.toContain('applied');
  });
});
