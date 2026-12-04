// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';

import {
  AUTHORITY_CLASSES,
  GroundTruthShaSchema,
  PROPOSAL_OPS_V2,
  ProposalOpV2Schema,
  ProposalV2Schema,
  VerificationVerdictV2Schema,
} from './proposal-v2';

const id = '00000000-0000-4000-8000-000000000001';
const hash = `sha256:${'a'.repeat(64)}`;

const proposal = {
  id,
  workspaceId: id,
  kind: 'ku_update',
  op: 'UPDATE',
  target: { unitId: id, unitKey: 'system-component/billing' },
  baseRev: 2,
  payload: { statement: 'Billing runs nightly.' },
  payloadHash: hash,
  originKeys: ['src:abc'],
  authorityClass: 'code',
  validation: {
    schemaOk: true,
    citationSpansOk: true,
    classificationOk: true,
    scopeOk: true,
    flags: [],
  },
  riskClass: 'B',
  adaptationLocus: 'external-state',
  version: 1,
  supersedesProposalId: null,
  flags: [],
};

describe('proposal v2 schemas', () => {
  it('lists the eleven proposal operations', () => {
    expect(PROPOSAL_OPS_V2).toHaveLength(11);
    expect(Value.Check(ProposalOpV2Schema, 'CONTEST')).toBe(true);
  });

  it('rejects an unknown operation', () => {
    expect(Value.Check(ProposalOpV2Schema, 'DELETE')).toBe(false);
    expect(Value.Check(ProposalV2Schema, { ...proposal, op: 'DELETE' })).toBe(false);
  });

  it('accepts a complete proposal and rejects extra keys', () => {
    expect(Value.Check(ProposalV2Schema, proposal)).toBe(true);
    expect(Value.Check(ProposalV2Schema, { ...proposal, extra: 1 })).toBe(false);
  });

  it('rejects ku proposals without an origin key', () => {
    expect(Value.Check(ProposalV2Schema, { ...proposal, originKeys: [] })).toBe(false);
  });

  it('rejects a version below one and a negative base revision', () => {
    expect(Value.Check(ProposalV2Schema, { ...proposal, version: 0 })).toBe(false);
    expect(Value.Check(ProposalV2Schema, { ...proposal, baseRev: -1 })).toBe(false);
  });

  it('knows eleven authority classes including synthetic', () => {
    expect(AUTHORITY_CLASSES).toHaveLength(11);
    expect(AUTHORITY_CLASSES).toContain('synthetic');
  });

  it('accepts git and ddl ground-truth values only', () => {
    expect(Value.Check(GroundTruthShaSchema, `git:${'b'.repeat(40)}`)).toBe(true);
    expect(Value.Check(GroundTruthShaSchema, `git:${'b'.repeat(64)}`)).toBe(true);
    expect(Value.Check(GroundTruthShaSchema, `ddl:sha256:${'c'.repeat(64)}`)).toBe(true);
    expect(Value.Check(GroundTruthShaSchema, `git:${'b'.repeat(39)}`)).toBe(false);
    expect(Value.Check(GroundTruthShaSchema, `ddl:${'c'.repeat(64)}`)).toBe(false);
    expect(Value.Check(GroundTruthShaSchema, 'b'.repeat(40))).toBe(false);
  });

  it('validates verification verdicts', () => {
    const verdict = {
      proposalId: id,
      verdict: 'entailed',
      judgeProfile: 'default',
      modelFamily: 'family-a',
      evidenceIds: [id],
    };
    expect(Value.Check(VerificationVerdictV2Schema, verdict)).toBe(true);
    expect(Value.Check(VerificationVerdictV2Schema, { ...verdict, verdict: 'maybe' })).toBe(false);
  });
});
