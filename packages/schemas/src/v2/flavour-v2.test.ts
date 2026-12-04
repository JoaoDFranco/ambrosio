// SPDX-License-Identifier: Apache-2.0
import { Value } from '@sinclair/typebox/value';
import { describe, expect, it } from 'vitest';

import {
  LIFT_TIERS,
  NULL_SEMANTICS,
  ORDERING_FIELDS,
  ORG_ROLES,
  OrgRoleCatalogueSchema,
  OutcomeContractSchema,
  DataSemanticsSchema,
  TIME_GRAINS,
  TIME_PRECISIONS,
  TIME_PRECISION_RULES,
  UnitFlavourV2Schema,
  VERIFICATION_MODES,
} from './flavour-v2';
import { SOURCE_EVENT_KINDS, SourceEventSchema } from './source-event-v2';
import { USE_CHECK_KINDS, UseLedgerEntrySchema } from './use-ledger-v2';

const flavour = {
  key: 'core/feature-flag',
  memoryType: 'semantic',
  schema: { required: ['flagName'], properties: { flagName: { type: 'string' } } },
  verification: { method: 'code-anchor' },
  halfLifeDays: 60,
  dok: [1],
  template: 'book/feature-flag',
  extractors: ['pr-diff'],
  verificationMode: 'truth',
  ordering: 'commit-sha',
  timePrecisionRule: 'required',
  outcomeContractRequired: false,
};

const uuid = '018f1234-5678-7890-abcd-ef1234567890';

describe('flavour v2 enums', () => {
  it('lists each closed set exactly', () => {
    expect(VERIFICATION_MODES).toEqual(['truth', 'outcome', 'owner']);
    expect(ORDERING_FIELDS).toEqual([
      'commit-sha',
      'deployment',
      'decision-date',
      'schema-version',
      'none',
    ]);
    expect(TIME_PRECISION_RULES).toEqual(['default-instant', 'required', 'unused']);
    expect(TIME_PRECISIONS).toEqual(['year', 'month', 'day', 'instant']);
    expect(ORG_ROLES).toEqual(['position', 'taxonomy', 'routing-index', 'gateway', 'unit']);
    expect(LIFT_TIERS).toEqual(['T1', 'T2', 'T3']);
    expect(TIME_GRAINS).toHaveLength(8);
    expect(NULL_SEMANTICS).toEqual(['unknown', 'not-applicable', 'zero', 'excluded']);
  });
});

describe('UnitFlavourV2Schema', () => {
  it('accepts a flavour with the v2 fields and optional extras', () => {
    expect(Value.Check(UnitFlavourV2Schema, flavour)).toBe(true);
    expect(
      Value.Check(UnitFlavourV2Schema, {
        ...flavour,
        orgRole: 'gateway',
        prefixRule: 'most-specific-wins',
        liftTiers: ['T1', 'T3'],
        dataSemantics: { required: ['unit'] },
      }),
    ).toBe(true);
  });

  it('rejects a flavour without a verification mode', () => {
    const rest = Object.fromEntries(
      Object.entries(flavour).filter(([key]) => key !== 'verificationMode'),
    );
    expect(Value.Check(UnitFlavourV2Schema, rest)).toBe(false);
  });

  it('rejects the V1 authority block and unknown enum members', () => {
    expect(
      Value.Check(UnitFlavourV2Schema, {
        ...flavour,
        authority: { code: 1, tests: 1, doc: 1, meeting: 1, slack: 1 },
      }),
    ).toBe(false);
    expect(Value.Check(UnitFlavourV2Schema, { ...flavour, ordering: 'alphabetical' })).toBe(false);
    expect(Value.Check(UnitFlavourV2Schema, { ...flavour, verificationMode: 'vote' })).toBe(false);
  });
});

describe('outcome contract and data semantics schemas', () => {
  it('requires every outcome contract field to be non-empty', () => {
    const contract = { preconditions: 'a', expectedObservation: 'b', failureCondition: 'c' };
    expect(Value.Check(OutcomeContractSchema, contract)).toBe(true);
    expect(Value.Check(OutcomeContractSchema, { ...contract, failureCondition: '' })).toBe(false);
  });

  it('accepts IANA zones and rejects other time zone spellings', () => {
    expect(Value.Check(DataSemanticsSchema, { timeZone: 'America/New_York' })).toBe(true);
    expect(Value.Check(DataSemanticsSchema, { timeZone: 'UTC' })).toBe(true);
    expect(Value.Check(DataSemanticsSchema, { timeZone: 'eastern time' })).toBe(false);
    expect(Value.Check(DataSemanticsSchema, { timeGrain: 'fortnight' })).toBe(false);
    expect(Value.Check(DataSemanticsSchema, { nullSemantics: { amount: 'zero' } })).toBe(true);
    expect(Value.Check(DataSemanticsSchema, { nullSemantics: { amount: 'maybe' } })).toBe(false);
  });
});

describe('OrgRoleCatalogueSchema', () => {
  it('accepts a catalogue and rejects a wrong kind', () => {
    const catalogue = {
      key: 'core/org-brain-roles',
      kind: 'org-role-catalogue',
      roles: [{ key: 'gateway', orgRole: 'gateway', description: 'Entry summary', maxTokens: 120 }],
    };
    expect(Value.Check(OrgRoleCatalogueSchema, catalogue)).toBe(true);
    expect(Value.Check(OrgRoleCatalogueSchema, { ...catalogue, kind: 'other' })).toBe(false);
  });
});

describe('source event and use ledger schemas', () => {
  const event = {
    id: uuid,
    sourceId: null,
    sourceKey: 'doc:abc',
    kind: 'deleted',
    reason: 'owner removed the document',
    recordedAt: '2025-03-01T10:00:00Z',
    actor: 'owner',
  };

  it('accepts a source event whose source row is gone and rejects unknown kinds', () => {
    expect(SOURCE_EVENT_KINDS).toHaveLength(5);
    expect(Value.Check(SourceEventSchema, event)).toBe(true);
    expect(Value.Check(SourceEventSchema, { ...event, kind: 'expired' })).toBe(false);
    expect(Value.Check(SourceEventSchema, { ...event, actor: 'someone' })).toBe(false);
  });

  it('accepts a ledger entry without person fields and rejects extra keys', () => {
    const entry = {
      unitId: uuid,
      workItemId: uuid,
      runId: uuid,
      sha: 'a'.repeat(40),
      passed: true,
      checkKind: 'ci',
      recordedAt: '2025-03-01T10:00:00Z',
    };
    expect(USE_CHECK_KINDS).toEqual(['test', 'ci', 'execution']);
    expect(Value.Check(UseLedgerEntrySchema, entry)).toBe(true);
    expect(Value.Check(UseLedgerEntrySchema, { ...entry, author: 'someone' })).toBe(false);
    expect(Value.Check(UseLedgerEntrySchema, { ...entry, checkKind: 'vibes' })).toBe(false);
  });
});
