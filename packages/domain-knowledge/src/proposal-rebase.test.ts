// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { hashPayload } from '@ambrosio/kernel';
import type { ProposalV2, ProposalValidation } from '@ambrosio/schemas';

import { rebaseProposal } from './proposal-rebase';

const id = '00000000-0000-4000-8000-000000000001';
const okValidation: ProposalValidation = {
  schemaOk: true,
  citationSpansOk: true,
  classificationOk: true,
  scopeOk: true,
  flags: [],
};

function proposal(overrides: Partial<ProposalV2> = {}): ProposalV2 {
  const payload = { statement: 'Billing runs nightly.', owner: 'finance' };
  return {
    id,
    workspaceId: id,
    kind: 'ku_update',
    op: 'UPDATE',
    target: { unitId: id, unitKey: 'system-component/billing' },
    baseRev: 2,
    payload,
    payloadHash: hashPayload(payload),
    originKeys: ['src:a'],
    authorityClass: 'code',
    validation: okValidation,
    riskClass: 'B',
    adaptationLocus: 'external-state',
    version: 1,
    supersedesProposalId: null,
    flags: [],
    ...overrides,
  };
}

const baseline = { statement: 'Billing runs weekly.', owner: 'finance', tier: 'gold' };

describe('rebaseProposal', () => {
  it('rebases a change that does not overlap the current changes', () => {
    const current = {
      rev: 5,
      statement: 'Billing runs weekly.',
      payload: { ...baseline, tier: 'platinum' },
      baselinePayload: baseline,
    };
    const result = rebaseProposal(
      proposal({ payload: { statement: 'Billing runs nightly.' } }),
      current,
      () => okValidation,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.baseRev).toBe(5);
    expect(result.value.payload).toEqual({
      statement: 'Billing runs nightly.',
      owner: 'finance',
      tier: 'platinum',
    });
    expect(result.value.payloadHash).toBe(hashPayload(result.value.payload));
  });

  it('sets the next version, supersedes the old proposal and re-validates', () => {
    const current = {
      rev: 3,
      statement: 'Billing runs weekly.',
      payload: baseline,
      baselinePayload: baseline,
    };
    const flagged: ProposalValidation = { ...okValidation, scopeOk: false, flags: ['scope'] };
    const result = rebaseProposal(
      proposal({ payload: { statement: 'Billing runs nightly.' } }),
      current,
      () => flagged,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.version).toBe(2);
    expect(result.value.supersedesProposalId).toBe(id);
    expect(result.value.id).not.toBe(id);
    expect(result.value.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    expect(result.value.validation).toEqual(flagged);
  });

  it('reports a conflict naming the fields changed on both sides', () => {
    const current = {
      rev: 4,
      statement: 'Billing runs hourly.',
      payload: { ...baseline, statement: 'Billing runs hourly.', owner: 'platform' },
      baselinePayload: baseline,
    };
    const result = rebaseProposal(
      proposal({ payload: { statement: 'Billing runs nightly.', owner: 'ops' } }),
      current,
      () => okValidation,
    );
    expect(result.ok ? null : result.error.code).toBe('conflict');
    expect(!result.ok && result.error.details).toEqual({ fields: ['owner', 'statement'] });
  });

  it('accepts a field both sides changed to the same value', () => {
    const current = {
      rev: 4,
      statement: 'Billing runs nightly.',
      payload: { ...baseline, statement: 'Billing runs nightly.' },
      baselinePayload: baseline,
    };
    const result = rebaseProposal(
      proposal({ payload: { statement: 'Billing runs nightly.' } }),
      current,
      () => okValidation,
    );
    expect(result.ok).toBe(true);
  });

  it('fails closed when a touched field exists now and no baseline is known', () => {
    const current = {
      rev: 4,
      statement: 'Billing runs hourly.',
      payload: { statement: 'Billing runs hourly.' },
    };
    const result = rebaseProposal(
      proposal({ payload: { statement: 'Billing runs nightly.' } }),
      current,
      () => okValidation,
    );
    expect(result.ok ? null : result.error.code).toBe('conflict');
  });

  it('never rebases an ADD proposal', () => {
    const current = { rev: 1, statement: 's', payload: {} };
    const result = rebaseProposal(proposal({ op: 'ADD', baseRev: 0 }), current, () => okValidation);
    expect(result.ok ? null : result.error.code).toBe('invariant_violated');
  });

  it('rejects non-object payloads', () => {
    const current = { rev: 1, statement: 's', payload: {} };
    const result = rebaseProposal(proposal({ payload: 'text' }), current, () => okValidation);
    expect(result.ok ? null : result.error.code).toBe('validation_failed');
  });

  it('is deterministic for equal inputs', () => {
    const current = {
      rev: 3,
      statement: 'Billing runs weekly.',
      payload: baseline,
      baselinePayload: baseline,
    };
    const input = proposal({ payload: { statement: 'Billing runs nightly.' } });
    const first = rebaseProposal(input, current, () => okValidation);
    const second = rebaseProposal(input, current, () => okValidation);
    expect(first).toEqual(second);
  });
});
