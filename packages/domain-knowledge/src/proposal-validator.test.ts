// SPDX-License-Identifier: Apache-2.0
import { sha256Hex } from '@ambrosio/kernel';
import type { ProposalV2, UnitFlavourV2 } from '@ambrosio/schemas';
import { describe, expect, it } from 'vitest';

import {
  decideAfterValidation,
  toProposalValidation,
  validateProposal,
  type ValidationInput,
} from './proposal-validator';

const snapshotText = 'The retry limit is five attempts.';
const quote = 'retry limit is five';

const flavour: UnitFlavourV2 = {
  key: 'core/business-rule',
  memoryType: 'semantic',
  schema: { required: ['rule'], properties: { rule: { type: 'string' } } },
  verification: { method: 'owner-confirmation' },
  halfLifeDays: 180,
  dok: [1],
  template: 'book/rule',
  extractors: ['doc'],
  verificationMode: 'truth',
  ordering: 'none',
  timePrecisionRule: 'required',
  outcomeContractRequired: false,
};

const firstSpan = {
  snapshotText,
  locator: { start: 4, end: 4 + quote.length },
  quote,
  quoteSha256: sha256Hex(quote),
};

const base = (overrides: Partial<ValidationInput> = {}): ValidationInput => ({
  proposal: {} as ProposalV2,
  spans: [
    {
      snapshotText,
      locator: { start: 4, end: 4 + quote.length },
      quote,
      quoteSha256: sha256Hex(quote),
    },
  ],
  relationTargets: [{ unitKey: 'acme/rules/other', status: 'accepted' }],
  flavour,
  body: { rule: 'Retry five times.' },
  validFrom: '2024-01',
  validTo: '2024-06',
  precision: 'month',
  unitKey: 'acme/rules/retry',
  allowedScopePrefixes: ['acme/rules'],
  classification: 'internal',
  evidenceClassifications: ['public', 'internal'],
  ...overrides,
});

describe('validateProposal', () => {
  it('passes every check for a well-formed proposal', () => {
    const report = validateProposal(base());
    expect(report.errors).toEqual([]);
    expect(decideAfterValidation(report, 0)).toEqual({ kind: 'accept' });
  });

  it('fails the quote check when the snapshot text differs at the locator', () => {
    const report = validateProposal(
      base({ spans: [{ ...firstSpan, snapshotText: 'Something else entirely here.' }] }),
    );
    expect(report.quoteHashOk).toBe(false);
  });

  it('fails the quote check when the quote hash differs', () => {
    const report = validateProposal(base({ spans: [{ ...firstSpan, quoteSha256: 'bad' }] }));
    expect(report.quoteHashOk).toBe(false);
  });

  it('fails the relation check for a missing or deprecated target', () => {
    expect(
      validateProposal(base({ relationTargets: [{ unitKey: 'x', status: null }] })).relationsOk,
    ).toBe(false);
    expect(
      validateProposal(base({ relationTargets: [{ unitKey: 'x', status: 'deprecated' }] }))
        .relationsOk,
    ).toBe(false);
    expect(
      validateProposal(base({ relationTargets: [{ unitKey: 'x', status: 'rejected' }] }))
        .relationsOk,
    ).toBe(false);
  });

  it('fails the schema check for a missing required field and an undeclared field', () => {
    expect(validateProposal(base({ body: {} })).schemaOk).toBe(false);
    expect(validateProposal(base({ body: { rule: 'x', extra: 1 } })).schemaOk).toBe(false);
  });

  it('fails the schema check when a new outcome revision lacks its contract', () => {
    const report = validateProposal(
      base({ flavour: { ...flavour, outcomeContractRequired: true } }),
    );
    expect(report.schemaOk).toBe(false);
  });

  it('fails the schema check when a metric definition lacks data semantics', () => {
    const report = validateProposal(
      base({ flavour: { ...flavour, key: 'core/metric-definition' } }),
    );
    expect(report.schemaOk).toBe(false);
  });

  it('fails the time check when the range is reversed, or precision is missing or forbidden', () => {
    expect(validateProposal(base({ validFrom: '2024-07', validTo: '2024-06' })).timeOk).toBe(false);
    expect(validateProposal(base({ precision: null })).timeOk).toBe(false);
    expect(
      validateProposal(base({ flavour: { ...flavour, timePrecisionRule: 'unused' } })).timeOk,
    ).toBe(false);
  });

  it('validates a lone time bound when the other is open', () => {
    expect(validateProposal(base({ validFrom: 'soon', validTo: null })).timeOk).toBe(false);
    expect(validateProposal(base({ validFrom: null, validTo: '2024-13' })).timeOk).toBe(false);
    expect(validateProposal(base({ validFrom: '2024-01', validTo: null })).timeOk).toBe(true);
  });

  it('rejects a body field that only exists on the object prototype', () => {
    const report = validateProposal(base({ body: { rule: 'x', constructor: 'y' } }));
    expect(report.schemaOk).toBe(false);
  });

  it('fails the scope check outside the allowed prefixes, matching on path boundaries', () => {
    expect(validateProposal(base({ unitKey: 'other/rules/x' })).scopeOk).toBe(false);
    expect(validateProposal(base({ unitKey: 'acme/rulesets/x' })).scopeOk).toBe(false);
  });

  it('fails the classification check when looser than the evidence', () => {
    const report = validateProposal(
      base({ classification: 'public', evidenceClassifications: ['confidential'] }),
    );
    expect(report.classificationOk).toBe(false);
  });
});

describe('decideAfterValidation', () => {
  it('repairs once and then discards listing the failed checks', () => {
    const report = validateProposal(base({ unitKey: 'other/x', body: {} }));
    expect(decideAfterValidation(report, 0).kind).toBe('repair');
    const final = decideAfterValidation(report, 1);
    expect(final).toEqual({
      kind: 'discard',
      reason: 'validation failed after repair: schema, scope',
    });
  });
});

describe('toProposalValidation', () => {
  it('maps failures onto the stored validation flags', () => {
    const validation = toProposalValidation(validateProposal(base({ unitKey: 'other/x' })));
    expect(validation).toEqual({
      schemaOk: true,
      citationSpansOk: true,
      classificationOk: true,
      scopeOk: false,
      flags: ['scope'],
    });
  });
});
