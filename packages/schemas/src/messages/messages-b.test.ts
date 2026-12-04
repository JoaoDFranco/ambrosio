// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { EVENT_TYPES } from '@ambrosio/kernel';
import { Value } from '@sinclair/typebox/value';

import { EventEnvelope } from './event-envelope';
import { OrchestrationPlan } from './orchestration-plan';
import { PackManifest } from './pack-manifest';
import { Proposal } from './proposal';
import { ReviewFinding } from './review-finding';

const headSha = 'a'.repeat(40);
const fingerprint = `sha256:${'c'.repeat(64)}`;
const dossierHash = `sha256:${'e'.repeat(64)}`;
const policyBundleHash = `sha256:${'f'.repeat(64)}`;

describe('finding, proposal, event, pack and plan message fixtures', () => {
  it('finding validates; missing headSha, policyVersion, severity blocker, unknown dimension rejected', () => {
    const finding = {
      fingerprint,
      round: 1,
      headSha,
      policyVersion: 'acme-rubrics@2.1.0',
      dimension: 'behaviour-preservation',
      severity: 'important',
      class: 'pre-flag-population-included',
      location: { path: 'src/metrics/open-rate.ts', startLine: 120, endLine: 134 },
      claim: 'Claim text.',
      scenario: 'Scenario text.',
      references: [{ kind: 'ku', ref: 'acme/analytics/email/missing-pixel-outcome@r3' }],
      verifier: { votes: 3, agree: 3, checkedBy: ['reading'] },
      status: 'open',
      humanVerdict: null,
    };
    expect(Value.Check(ReviewFinding, finding)).toBe(true);
    expect(Value.Check(ReviewFinding, { ...finding, headSha: undefined })).toBe(false);
    expect(Value.Check(ReviewFinding, { ...finding, policyVersion: '' })).toBe(false);
    expect(Value.Check(ReviewFinding, { ...finding, severity: 'blocker' })).toBe(false);
    expect(Value.Check(ReviewFinding, { ...finding, dimension: 'not-real' })).toBe(false);
  });

  it("proposal and MERGE/riskClass C validate; status 'applied' rejected", () => {
    const proposal = {
      kind: 'skill_delta',
      target: 'skill:pr-writer@1.2.0',
      rationale: 'Needs rollback guidance.',
      evidence: [{ kind: 'finding-verdicts', refs: ['f1'] }],
      status: 'open',
    };
    expect(Value.Check(Proposal, proposal)).toBe(true);
    expect(
      Value.Check(Proposal, {
        ...proposal,
        kind: 'ku_merge',
        op: 'MERGE',
        riskClass: 'C',
      }),
    ).toBe(true);
    expect(Value.Check(Proposal, { ...proposal, status: 'applied' })).toBe(false);
  });

  it('EventEnvelope accepts kernel EVENT_TYPES and rejects ticket.deleted; pack validates', () => {
    for (const type of EVENT_TYPES) {
      expect(
        Value.Check(EventEnvelope, {
          id: '018f1234-5678-7890-abcd-ef1234567890',
          type,
          aggregate: 'agg',
          aggregateId: '018f1234-5678-7890-abcd-ef1234567891',
          occurredAt: '2026-03-28T12:00:00Z',
          actor: 'actor',
          payload: {},
        }),
      ).toBe(true);
    }
    expect(
      Value.Check(EventEnvelope, {
        id: '018f1234-5678-7890-abcd-ef1234567890',
        type: 'ticket.deleted',
        aggregate: 'agg',
        aggregateId: 'id',
        occurredAt: '2026-03-28T12:00:00Z',
        actor: 'actor',
        payload: {},
      }),
    ).toBe(false);

    expect(
      Value.Check(PackManifest, {
        apiVersion: 'ambrosio/v1',
        kind: 'Pack',
        metadata: { id: 'acme', version: '0.1.0', visibility: 'private' },
        spec: {
          requires: { ambrosio: '>=1.0.0' },
          dependsOn: ['core@^1'],
          layer: 'org',
          locked: ['policies.externalWrites.requireApproval'],
          contents: ['tickets'],
        },
      }),
    ).toBe(true);
  });

  it('plan validates with dossierHash and fails when intake.dossierHash missing', () => {
    const plan = {
      planId: 'pl_01',
      workItem: 'DEMO-0000',
      profile: 'demo-team',
      variant: 'standard',
      intake: {
        id: 'in_01',
        origin: 'imported',
        depth: 'deep',
        dossierHash,
        openBlockingQuestions: 0,
        assumptions: [],
      },
      steps: [
        {
          id: 's1',
          role: 'researcher',
          blueprint: 'researcher@3',
          modelClass: 'fast-coder',
          dependsOn: [],
        },
      ],
      expectedPrs: [],
      prEdges: [],
      policyBundleHash,
      risks: [],
      questions: [],
      estimate: { minutes: 0, cursorUsage: 'low' },
    };
    expect(Value.Check(OrchestrationPlan, plan)).toBe(true);
    expect(
      Value.Check(OrchestrationPlan, {
        ...plan,
        intake: { ...plan.intake, dossierHash: undefined },
      }),
    ).toBe(false);
  });

  it('open candidate finding without verifier validates; verified/dropped without verifier fail', () => {
    const base = {
      fingerprint,
      round: 1,
      headSha,
      policyVersion: 'acme-rubrics@2.1.0',
      dimension: 'correctness',
      severity: 'nit',
      class: 'example',
      location: { path: 'a.ts', startLine: 1, endLine: 2 },
      claim: 'c',
      scenario: 's',
      references: [],
      status: 'open',
      humanVerdict: null,
    };
    expect(Value.Check(ReviewFinding, base)).toBe(true);
    expect(Value.Check(ReviewFinding, { ...base, status: 'verified' })).toBe(false);
    expect(Value.Check(ReviewFinding, { ...base, status: 'dropped' })).toBe(false);
  });
});
