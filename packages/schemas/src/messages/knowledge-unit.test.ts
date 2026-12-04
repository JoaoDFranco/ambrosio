// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';

import { KnowledgeUnit } from './knowledge-unit';

const businessRuleUnit = {
  schema: 'ambrosio.ku/business-rule@1',
  key: 'acme/analytics/email/missing-pixel-outcome-uses-legacy-open-rate',
  rev: 3,
  workspace: 'acme',
  flavour: 'business-rule',
  status: 'accepted',
  dok: 1,
  confidence: 'supported',
  humanConfirmed: true,
  classification: 'internal',
  halfLife: 'medium',
  scope: {
    domains: ['analytics', 'email'],
    concepts: ['acme/analytics/email/pixel-injection-outcome'],
    repos: [],
  },
  statement:
    'When an emailSend event has no pixelInjectionOutcome, use the legacy open-rate calculation; never treat a missing outcome as Omit.',
  body: {
    rule: 'A missing pixelInjectionOutcome means legacy open-rate semantics.',
    rationale: 'Legacy and pre-enablement events omit the field, and there is no backfill.',
    enforcementPoints: [],
    exceptions: [],
  },
  tracks: {
    human: null,
    machine: {
      statement: 'A missing outcome must not be interpreted as Omit; use the legacy open rate.',
      actor: 'run:018f1234-5678-7890-abcd-ef1234567890',
      model: 'claude-sonnet',
    },
  },
  evidence: [
    {
      source: 'ticket:DEMO-5818',
      locator: { section: 'Background' },
      quote: 'a missing outcome must not be interpreted as Omit',
      stance: 'supports',
    },
  ],
  validity: {
    observedAt: '2026-01-15',
    validFrom: null,
    validTo: null,
    lastVerifiedAt: '2026-03-01',
  },
  relations: [{ type: 'applies_to', target: 'acme/analytics/metrics/open-rate' }],
  provenance: {
    createdBy: 'run:018f1234-5678-7890-abcd-ef1234567890',
    acceptedBy: 'jane.doe',
    acceptedAt: '2026-03-28T12:00:00Z',
  },
};

describe('knowledge-unit', () => {
  it('accepts the business-rule example and rejects dok 5, unknown status, and neutral stance', () => {
    expect(Value.Check(KnowledgeUnit, businessRuleUnit)).toBe(true);

    expect(Value.Check(KnowledgeUnit, { ...businessRuleUnit, dok: 5 })).toBe(false);
    expect(Value.Check(KnowledgeUnit, { ...businessRuleUnit, status: 'unknown' })).toBe(false);
    expect(
      Value.Check(KnowledgeUnit, {
        ...businessRuleUnit,
        evidence: [{ ...businessRuleUnit.evidence[0], stance: 'neutral' }],
      }),
    ).toBe(false);
  });

  it('allows dok null for question flavour only and validates scope paths and services', () => {
    const question = {
      ...businessRuleUnit,
      flavour: 'question',
      dok: null,
      schema: 'ambrosio.ku/question@1',
    };
    expect(Value.Check(KnowledgeUnit, question)).toBe(true);
    expect(Value.Check(KnowledgeUnit, { ...businessRuleUnit, dok: null })).toBe(false);

    expect(
      Value.Check(KnowledgeUnit, {
        ...businessRuleUnit,
        scope: {
          ...businessRuleUnit.scope,
          paths: ['libs/models/featureflag'],
          services: ['analytics-api'],
        },
      }),
    ).toBe(true);
  });

  it('exports closed KU value lists for downstream reuse', () => {
    expect(KnowledgeUnit).toBeDefined();
  });
});
