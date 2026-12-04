// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';

import { Proposal, compileValidator } from '@ambrosio/schemas';

import { hashPayload } from '@ambrosio/kernel';

import {
  buildProposal,
  buildProposalV2,
  isApplicable,
  type BuildProposalV2Input,
  type ProposalCandidate,
} from './proposal';
import { decideDedupe, type DedupeCandidate } from './dedupe';

const validateProposal = compileValidator(Proposal);

const evidenceSpan = {
  sourceId: '00000000-0000-4000-8000-000000000099',
  locator: { section: 'Intro' },
  quote: 'Quoted line.',
  stance: 'supports' as const,
};

const baseCandidate = (overrides: Partial<ProposalCandidate> = {}): ProposalCandidate => ({
  targetKey: 'acme/platform/new-rule',
  flavour: 'business-rule',
  statement: 'Validate outbound payloads.',
  dokLevel: 1,
  origin: 'machine',
  humanAuthorship: false,
  rationale: 'Extracted from the source note.',
  evidenceSpans: [evidenceSpan],
  ...overrides,
});

const dedupeCandidate = (overrides: Partial<DedupeCandidate> = {}): DedupeCandidate => ({
  batchKey: 'c1',
  workspaceId: 'ws-1',
  flavour: 'business-rule',
  statement: 'Validate outbound payloads.',
  ...overrides,
});

describe('buildProposal', () => {
  it('rejects machine candidates without evidence while human form proposals pass', () => {
    const machine = buildProposal({
      decision: decideDedupe(dedupeCandidate(), []),
      candidate: baseCandidate({ evidenceSpans: [] }),
      producedBy: 'run-1',
    });
    expect(machine.ok).toBe(false);
    if (machine.ok) {
      return;
    }
    expect(machine.error.code).toBe('validation_failed');

    const human = buildProposal({
      decision: decideDedupe(dedupeCandidate(), []),
      candidate: baseCandidate({
        origin: 'human',
        humanAuthorship: true,
        ingestMode: 'form',
        evidenceSpans: [],
      }),
      producedBy: 'jane.doe',
    });
    expect(human.ok).toBe(true);
    if (!human.ok || human.value === null) {
      return;
    }
    expect(validateProposal.check(human.value.proposal)).toBe(true);
  });

  it('rejects a run or job producer that claims human form authorship without evidence', () => {
    for (const producedBy of ['run:018f1234', 'job:batch-1']) {
      const result = buildProposal({
        decision: decideDedupe(dedupeCandidate(), []),
        candidate: baseCandidate({
          origin: 'human',
          humanAuthorship: true,
          ingestMode: 'form',
          evidenceSpans: [],
        }),
        producedBy,
      });
      expect(result.ok).toBe(false);
      if (result.ok) {
        continue;
      }
      expect(result.error.code).toBe('validation_failed');
    }
  });

  it('treats a run producer claiming human origin as machine for depth three and four', () => {
    const claimed = buildProposal({
      decision: decideDedupe(dedupeCandidate(), []),
      candidate: baseCandidate({ origin: 'human', humanAuthorship: true, dokLevel: 3 }),
      producedBy: 'run:018f1234',
    });
    expect(claimed.ok).toBe(false);
    if (claimed.ok) {
      return;
    }
    expect(claimed.error.code).toBe('invariant_violated');

    const human = buildProposal({
      decision: decideDedupe(dedupeCandidate(), []),
      candidate: baseCandidate({ origin: 'human', humanAuthorship: true, dokLevel: 3 }),
      producedBy: 'jane.doe',
    });
    expect(human.ok).toBe(true);
  });

  it('rejects a deprecate from a run producer that claims human authorship without evidence', () => {
    const input = {
      op: 'DEPRECATE' as const,
      targetUnitKey: 'acme/platform/old-rule',
      origin: 'human' as const,
      humanAuthorship: true,
      rationale: 'Superseded by a newer rule.',
      evidenceSpans: [],
    };
    const claimed = buildProposal({ ...input, producedBy: 'run:018f1234' });
    expect(claimed.ok).toBe(false);
    if (claimed.ok) {
      return;
    }
    expect(claimed.error.code).toBe('validation_failed');

    const human = buildProposal({ ...input, producedBy: 'jane.doe' });
    expect(human.ok).toBe(true);
  });

  it('maps ADD to ku_create on the candidate key and UPDATE to ku_update on the matched unit', () => {
    const added = buildProposal({
      decision: decideDedupe(dedupeCandidate(), []),
      candidate: baseCandidate(),
      producedBy: 'run-1',
    });
    expect(added.ok).toBe(true);
    if (!added.ok || added.value === null) {
      return;
    }
    expect(added.value.proposal).toMatchObject({
      kind: 'ku_create',
      op: 'ADD',
      target: 'acme/platform/new-rule',
    });

    const decision = decideDedupe(dedupeCandidate({ statement: 'Check outbound payloads.' }), [
      {
        workspaceId: 'ws-1',
        unitKey: 'acme/platform/rule-a',
        flavour: 'business-rule',
        status: 'accepted',
        statement: 'Validate outbound payloads.',
        similarity: 0.9,
      },
    ]);
    expect(decision.op).toBe('UPDATE');
    const updated = buildProposal({ decision, candidate: baseCandidate(), producedBy: 'run-1' });
    expect(updated.ok).toBe(true);
    if (!updated.ok || updated.value === null) {
      return;
    }
    expect(updated.value.proposal).toMatchObject({ kind: 'ku_update', op: 'UPDATE' });
    expect(updated.value.proposal.target).toBe(decision.targetUnitKey);
    expect(validateProposal.check(updated.value.proposal)).toBe(true);
  });

  it('rejects an UPDATE decision without a target unit key', () => {
    const result = buildProposal({
      decision: { op: 'UPDATE', targetUnitKey: null, candidate: dedupeCandidate() },
      candidate: baseCandidate(),
      producedBy: 'run-1',
    });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('validation_failed');
  });

  it('encodes each evidence span so a quote containing a pipe decodes unchanged', () => {
    const span = { ...evidenceSpan, quote: '| Column A | Column B |' };
    const result = buildProposal({
      decision: decideDedupe(dedupeCandidate(), []),
      candidate: baseCandidate({ evidenceSpans: [span] }),
      producedBy: 'run-1',
    });
    expect(result.ok).toBe(true);
    if (!result.ok || result.value === null) {
      return;
    }
    const ref = result.value.proposal.evidence[0]?.refs[0] ?? '';
    expect(JSON.parse(ref)).toEqual(span);
  });

  it('rejects machine depth three and four candidates with invariant_violated', () => {
    for (const dokLevel of [3, 4] as const) {
      const result = buildProposal({
        decision: decideDedupe(dedupeCandidate(), []),
        candidate: baseCandidate({ dokLevel }),
        producedBy: 'run-1',
      });
      expect(result.ok).toBe(false);
      if (result.ok) {
        continue;
      }
      expect(result.error.code).toBe('invariant_violated');
    }
  });

  it('creates open proposals and only accepted human decisions are applicable', () => {
    const built = buildProposal({
      decision: decideDedupe(dedupeCandidate(), []),
      candidate: baseCandidate(),
      producedBy: 'run-1',
    });
    expect(built.ok).toBe(true);
    if (!built.ok || built.value === null) {
      return;
    }
    expect(built.value.proposal.status).toBe('open');
    expect(isApplicable(built.value)).toBe(false);

    const accepted = {
      ...built.value,
      proposal: { ...built.value.proposal, status: 'accepted' as const },
      decidedBy: 'jane.doe',
      decidedAt: '2026-04-01T12:00:00.000Z',
    };
    expect(isApplicable(accepted)).toBe(true);

    expect(isApplicable({ ...accepted, decidedBy: null })).toBe(false);
    expect(isApplicable({ ...accepted, decidedBy: 'run:018f1234' })).toBe(false);
    expect(isApplicable({ ...accepted, decidedBy: 'job:batch-1' })).toBe(false);
  });

  it('maps DEPRECATE input to ku_deprecate and NOOP yields no proposal', () => {
    const noop = buildProposal({
      decision: {
        op: 'NOOP',
        targetUnitKey: 'acme/platform/rule-a',
        candidate: dedupeCandidate(),
      },
      candidate: baseCandidate(),
      producedBy: 'run-1',
    });
    expect(noop.ok).toBe(true);
    if (!noop.ok) {
      return;
    }
    expect(noop.value).toBeNull();

    const deprecate = buildProposal({
      op: 'DEPRECATE',
      targetUnitKey: 'acme/platform/old-rule',
      origin: 'human',
      humanAuthorship: true,
      rationale: 'Superseded by a newer rule.',
      evidenceSpans: [evidenceSpan],
      producedBy: 'jane.doe',
    });
    expect(deprecate.ok).toBe(true);
    if (!deprecate.ok || deprecate.value === null) {
      return;
    }
    expect(deprecate.value.proposal.kind).toBe('ku_deprecate');
    expect(deprecate.value.proposal.op).toBe('DEPRECATE');
  });

  it('rejects proposals with empty rationale', () => {
    const result = buildProposal({
      decision: decideDedupe(dedupeCandidate(), []),
      candidate: baseCandidate({ rationale: '   ' }),
      producedBy: 'run-1',
    });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.error.code).toBe('validation_failed');
  });
});

describe('buildProposalV2', () => {
  const uuid = '00000000-0000-4000-8000-000000000001';
  const input: BuildProposalV2Input = {
    id: uuid,
    workspaceId: uuid,
    kind: 'ku_update',
    op: 'UPDATE',
    target: { unitId: uuid, unitKey: 'system-component/billing' },
    targetRev: 4,
    payload: { statement: 'Billing runs nightly.' },
    evidence: [
      { originKey: 'src:b', authorityClass: 'chat' },
      { originKey: 'src:a', authorityClass: 'code' },
      { originKey: 'src:a', authorityClass: 'code' },
    ],
    validation: {
      schemaOk: true,
      citationSpansOk: true,
      classificationOk: true,
      scopeOk: true,
      flags: [],
    },
    riskClass: 'B',
    adaptationLocus: 'external-state',
  };

  it('binds the payload hash, target revision and strongest authority', () => {
    const result = buildProposalV2(input);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.value.payloadHash).toBe(hashPayload(input.payload));
    expect(result.value.baseRev).toBe(4);
    expect(result.value.originKeys).toEqual(['src:a', 'src:b']);
    expect(result.value.authorityClass).toBe('code');
    expect(result.value.version).toBe(1);
    expect(result.value.supersedesProposalId).toBeNull();
  });

  it('uses base revision zero for ADD whatever the target revision', () => {
    const result = buildProposalV2({ ...input, op: 'ADD', kind: 'ku_create', targetRev: 9 });
    expect(result.ok && result.value.baseRev).toBe(0);
  });

  it('rejects a non-ADD proposal without a target revision', () => {
    expect(buildProposalV2({ ...input, targetRev: null }).ok).toBe(false);
    expect(buildProposalV2({ ...input, targetRev: 0 }).ok).toBe(false);
  });

  it('requires an origin key for knowledge proposals', () => {
    const result = buildProposalV2({ ...input, evidence: [] });
    expect(result.ok ? null : result.error.code).toBe('validation_failed');
  });

  it('rejects a payload that cannot be canonicalised', () => {
    const result = buildProposalV2({ ...input, payload: { value: Number.NaN } });
    expect(result.ok ? null : result.error.code).toBe('validation_failed');
  });
});
