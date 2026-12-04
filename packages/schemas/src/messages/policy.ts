// SPDX-License-Identifier: Apache-2.0
// Policy rules and compiled bundles; bundles are content-hashed so runs record the exact policy.

import { Type, type Static } from '@sinclair/typebox';

import { Sha256RefSchema, UnitRefSchema } from '../common';

const objectOptions = { additionalProperties: false as const };

/** Default chosen: important and nit match the review finding severities below blocker. */
export const POLICY_SEVERITIES = ['blocker', 'important', 'nit'] as const;
export type PolicySeverity = (typeof POLICY_SEVERITIES)[number];
const PolicySeveritySchema = Type.Union(POLICY_SEVERITIES.map((value) => Type.Literal(value)));

const policyCheckCore = {
  deterministic: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
  agentic: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
};

export const PolicyRule = Type.Object(
  {
    id: Type.String({ minLength: 1 }),
    title: Type.String({ minLength: 1 }),
    source: Type.String({ minLength: 1 }),
    appliesWhen: Type.String({ minLength: 1 }),
    check: Type.Union([
      Type.Object(
        {
          deterministic: Type.String({ minLength: 1 }),
          agentic: policyCheckCore.agentic,
        },
        objectOptions,
      ),
      Type.Object(
        {
          deterministic: policyCheckCore.deterministic,
          agentic: Type.String({ minLength: 1 }),
        },
        objectOptions,
      ),
    ]),
    severity: PolicySeveritySchema,
    evidenceRequired: Type.Array(Type.String({ minLength: 1 })),
  },
  objectOptions,
);
export type PolicyRule = Static<typeof PolicyRule>;

export const PolicyBundle = Type.Object(
  {
    bundleHash: Sha256RefSchema,
    rules: Type.Array(Type.String({ minLength: 1 })),
    brainlifts: Type.Array(UnitRefSchema),
    conventions: Type.Array(Type.String()),
  },
  objectOptions,
);
export type PolicyBundle = Static<typeof PolicyBundle>;
