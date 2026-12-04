// SPDX-License-Identifier: Apache-2.0
// Unit flavour v2: verification mode, ordering, time precision, outcome contract and data semantics.

import { Type, type Static } from '@sinclair/typebox';

import { NamespacedKeySchema } from '../common';
import { UnitFlavour } from '../messages/unit-flavour';

const objectOptions = { additionalProperties: false as const };

export const VERIFICATION_MODES = ['truth', 'outcome', 'owner'] as const;
export type VerificationMode = (typeof VERIFICATION_MODES)[number];
export const VerificationModeSchema = Type.Union(VERIFICATION_MODES.map((v) => Type.Literal(v)));

export const ORDERING_FIELDS = [
  'commit-sha',
  'deployment',
  'decision-date',
  'schema-version',
  'none',
] as const;
export type OrderingField = (typeof ORDERING_FIELDS)[number];
export const OrderingFieldSchema = Type.Union(ORDERING_FIELDS.map((v) => Type.Literal(v)));

export const TIME_PRECISION_RULES = ['default-instant', 'required', 'unused'] as const;
export type TimePrecisionRule = (typeof TIME_PRECISION_RULES)[number];
export const TimePrecisionRuleSchema = Type.Union(TIME_PRECISION_RULES.map((v) => Type.Literal(v)));

export const TIME_PRECISIONS = ['year', 'month', 'day', 'instant'] as const;
export type TimePrecision = (typeof TIME_PRECISIONS)[number];
export const TimePrecisionSchema = Type.Union(TIME_PRECISIONS.map((v) => Type.Literal(v)));

export const ORG_ROLES = ['position', 'taxonomy', 'routing-index', 'gateway', 'unit'] as const;
export type OrgRole = (typeof ORG_ROLES)[number];
export const OrgRoleSchema = Type.Union(ORG_ROLES.map((v) => Type.Literal(v)));

export const LIFT_TIERS = ['T1', 'T2', 'T3'] as const;
export type LiftTier = (typeof LIFT_TIERS)[number];
export const LiftTierSchema = Type.Union(LIFT_TIERS.map((v) => Type.Literal(v)));

export const TIME_GRAINS = [
  'none',
  'minute',
  'hour',
  'day',
  'week',
  'month',
  'quarter',
  'year',
] as const;
export type TimeGrain = (typeof TIME_GRAINS)[number];
export const TimeGrainSchema = Type.Union(TIME_GRAINS.map((v) => Type.Literal(v)));

export const NULL_SEMANTICS = ['unknown', 'not-applicable', 'zero', 'excluded'] as const;
export type NullSemantic = (typeof NULL_SEMANTICS)[number];
export const NullSemanticSchema = Type.Union(NULL_SEMANTICS.map((v) => Type.Literal(v)));

export const OutcomeContractSchema = Type.Object(
  {
    preconditions: Type.String({ minLength: 1 }),
    expectedObservation: Type.String({ minLength: 1 }),
    failureCondition: Type.String({ minLength: 1 }),
  },
  objectOptions,
);
export type OutcomeContract = Static<typeof OutcomeContractSchema>;

export const DataSemanticsSchema = Type.Object(
  {
    unit: Type.Optional(Type.String({ minLength: 1 })),
    timeGrain: Type.Optional(TimeGrainSchema),
    timeZone: Type.Optional(
      Type.String({ pattern: '^(?:UTC|[A-Za-z]+(?:_[A-Za-z]+)*(?:/[A-Za-z0-9_+-]+)+)$' }),
    ),
    nullSemantics: Type.Optional(Type.Record(Type.String({ minLength: 1 }), NullSemanticSchema)),
    defaultFilters: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
    canonicalSource: Type.Optional(Type.String({ minLength: 1 })),
    synonyms: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
  },
  objectOptions,
);
export type DataSemantics = Static<typeof DataSemanticsSchema>;

const v1Properties = Type.Omit(UnitFlavour, ['authority']).properties;

export const UnitFlavourV2Schema = Type.Object(
  {
    ...v1Properties,
    verificationMode: VerificationModeSchema,
    ordering: OrderingFieldSchema,
    timePrecisionRule: TimePrecisionRuleSchema,
    outcomeContractRequired: Type.Boolean(),
    dataSemantics: Type.Optional(
      Type.Object({ required: Type.Array(Type.String({ minLength: 1 })) }, objectOptions),
    ),
    orgRole: Type.Optional(OrgRoleSchema),
    prefixRule: Type.Optional(Type.Literal('most-specific-wins')),
    liftTiers: Type.Optional(Type.Array(LiftTierSchema)),
  },
  objectOptions,
);
export type UnitFlavourV2 = Static<typeof UnitFlavourV2Schema>;

export const OrgRoleCatalogueSchema = Type.Object(
  {
    key: NamespacedKeySchema,
    kind: Type.Literal('org-role-catalogue'),
    roles: Type.Array(
      Type.Object(
        {
          key: Type.String({ minLength: 1 }),
          orgRole: OrgRoleSchema,
          description: Type.String({ minLength: 1 }),
          maxTokens: Type.Optional(Type.Integer({ minimum: 1 })),
        },
        objectOptions,
      ),
    ),
  },
  objectOptions,
);
export type OrgRoleCatalogue = Static<typeof OrgRoleCatalogueSchema>;
