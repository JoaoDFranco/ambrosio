// SPDX-License-Identifier: Apache-2.0
// Local model profiles, bake-off results and confidential LoRA adapter manifests.

import { Type, type Static, type TLiteral, type TUnion } from '@sinclair/typebox';

import { Iso8601Schema, Sha256RefSchema } from '../common';
import { ModelFamilyRefSchema } from './harness-schemas';

const objectOptions = { additionalProperties: false as const };

function literalUnion<const V extends readonly string[]>(values: V): TUnion<TLiteral<V[number]>[]> {
  return Type.Union(values.map((value) => Type.Literal(value)));
}

export const LOCAL_RUNTIMES = ['ollama', 'mlx-lm', 'llama-cpp', 'vllm', 'onnx-jev'] as const;
export type LocalRuntime = (typeof LOCAL_RUNTIMES)[number];
export const LocalRuntimeSchema = literalUnion(LOCAL_RUNTIMES);

export const HARDWARE_TIERS = ['le_4gb', 'gb_8_12', 'gb_16_32', 'gb_48_plus'] as const;
export type HardwareTier = (typeof HARDWARE_TIERS)[number];
export const HardwareTierSchema = literalUnion(HARDWARE_TIERS);

export const CASCADE_TIERS = ['L0', 'L1', 'L2', 'L3'] as const;
export type CascadeTier = (typeof CASCADE_TIERS)[number];
export const CascadeTierSchema = literalUnion(CASCADE_TIERS);

export const LocalModelProfileSchema = Type.Object(
  {
    id: Type.String({ minLength: 1 }),
    modelId: Type.String({ minLength: 1 }),
    family: ModelFamilyRefSchema,
    runtime: LocalRuntimeSchema,
    locator: Type.String({
      minLength: 1,
      pattern: '^(?!/)(?!.*\\.\\.)(?!.*\\\\)(?!.*://)[^\\\\]+$',
    }),
    weightsSha256: Sha256RefSchema,
    license: Type.String({ minLength: 1 }),
    licenseApproved: Type.Boolean(),
    parameterBillions: Type.Number({ exclusiveMinimum: 0 }),
    activeParameterBillions: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
    contextTokens: Type.Integer({ minimum: 1 }),
    quantization: Type.String({ minLength: 1 }),
    hardwareTier: HardwareTierSchema,
    assignedTier: Type.Union([Type.Literal('L1'), Type.Literal('L2')]),
    jobs: Type.Array(Type.String({ minLength: 1 })),
    eligibleToClose: Type.Boolean({ default: false }),
    verifiedAt: Type.Optional(Iso8601Schema),
  },
  { ...objectOptions, $id: 'LocalModelProfile' },
);
export type LocalModelProfile = Static<typeof LocalModelProfileSchema>;

export const LocalModelBakeoffResultSchema = Type.Object(
  {
    profileId: Type.String({ minLength: 1 }),
    job: Type.String({ minLength: 1 }),
    schemaAdherence: Type.Number({ minimum: 0, maximum: 1 }),
    citationFaithfulness: Type.Number({ minimum: 0, maximum: 1 }),
    p95LatencyMs: Type.Number({ minimum: 0 }),
    peakRamGb: Type.Union([Type.Number({ minimum: 0 }), Type.Null()]),
    ownerPrecisionPer100: Type.Optional(Type.Integer({ minimum: 0, maximum: 100 })),
    passed: Type.Boolean(),
  },
  { ...objectOptions, $id: 'LocalModelBakeoffResult' },
);
export type LocalModelBakeoffResult = Static<typeof LocalModelBakeoffResultSchema>;

export const LoraAdapterManifestSchema = Type.Object(
  {
    id: Type.String({ minLength: 1 }),
    baseModelId: Type.String({ minLength: 1 }),
    permittedJob: Type.String({ minLength: 1 }),
    osiLicense: Type.String({ minLength: 1 }),
    adapterSha256: Sha256RefSchema,
    trainingSplitCutoffAt: Iso8601Schema,
    provenanceHash: Sha256RefSchema,
    classification: Type.Literal('confidential'),
    registeredBy: Type.Literal('human_owner'),
    registeredAt: Iso8601Schema,
  },
  { ...objectOptions, $id: 'LoraAdapterManifest' },
);
export type LoraAdapterManifest = Static<typeof LoraAdapterManifestSchema>;
