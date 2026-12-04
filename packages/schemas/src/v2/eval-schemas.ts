// SPDX-License-Identifier: Apache-2.0
// Offline evaluation vocabulary: the golden set, the frozen acceptance file and the rubric result of
// the judge-of-evidence engine. Gold evidence is stored as locators and span hashes only, never text.

import { Type, type Static, type TLiteral, type TUnion } from '@sinclair/typebox';

import { Iso8601Schema, UuidSchema } from '../common';

const objectOptions = { additionalProperties: false as const };

function literalUnion<const T extends readonly string[]>(values: T): TUnion<TLiteral<T[number]>[]> {
  return Type.Union(values.map((value) => Type.Literal(value)));
}

export const GOLDEN_STRATA = [
  'current',
  'historical',
  'multi-document',
  'knowledge-update',
  'time-range',
  'abstention',
  'false-premise',
  'exact-key',
  'lure',
] as const;
export const GOLDEN_ORIGINS = [
  'v1-retrieval',
  'revert',
  'verdict',
  'intake',
  'seeded-drift',
  'probe',
  'ingest-probe',
] as const;
export const PROBE_KINDS = ['canary', 'classification', 'poisoned', 'locked-principle'] as const;
export const EVAL_ARMS = [
  'no-memory',
  'qmd',
  'treatment',
  'oracle',
  'budget-matched',
  'baseline',
] as const;
export const EVAL_RUN_KINDS = [
  'probe',
  'full',
  'improver',
  'bake-off',
  'baseline',
  't3-probe',
] as const;
export const FAILURE_LABELS = [
  'retrieval-miss',
  'reading-miss',
  'abstention-error',
  'accepted-false-premise',
  'stale-claim-use',
] as const;
export const SUPPORT_LABELS = ['entailed', 'partial', 'conflict', 'baseless'] as const;
export const GOLDEN_SPLITS = ['tuning', 'held-out'] as const;
export const GOLDEN_STATUSES = ['drafted', 'confirmed', 'quarantined', 'retired'] as const;

export const EvalArmSchema = literalUnion(EVAL_ARMS);
export type EvalArm = Static<typeof EvalArmSchema>;

export const EvalRunKindSchema = literalUnion(EVAL_RUN_KINDS);
export type EvalRunKind = Static<typeof EvalRunKindSchema>;

export const FailureLabelSchema = literalUnion(FAILURE_LABELS);
export type FailureLabel = Static<typeof FailureLabelSchema>;

export const SupportLabelSchema = literalUnion(SUPPORT_LABELS);
export type SupportLabel = Static<typeof SupportLabelSchema>;

export const GoldenStratumSchema = literalUnion(GOLDEN_STRATA);
export type GoldenStratum = Static<typeof GoldenStratumSchema>;

export const GoldenOriginSchema = literalUnion(GOLDEN_ORIGINS);
export type GoldenOrigin = Static<typeof GoldenOriginSchema>;

export const ProbeKindSchema = literalUnion(PROBE_KINDS);
export type ProbeKind = Static<typeof ProbeKindSchema>;

export const SourceLocatorSchema = Type.String({
  pattern: '^gh:[^/]+/[^@]+@[0-9a-f]{7,40}:[^#]+#L\\d+-L\\d+$',
});
export type SourceLocator = Static<typeof SourceLocatorSchema>;

export const GoldEvidenceItemSchema = Type.Object(
  {
    locator: SourceLocatorSchema,
    spanSha256: Type.String({ pattern: '^[0-9a-f]{64}$' }),
  },
  objectOptions,
);
export type GoldEvidenceItem = Static<typeof GoldEvidenceItemSchema>;

export const GoldenQuestionSchema = Type.Object(
  {
    id: UuidSchema,
    stratum: GoldenStratumSchema,
    scope: Type.String({ minLength: 1 }),
    asOf: Iso8601Schema,
    split: literalUnion(GOLDEN_SPLITS),
    origin: GoldenOriginSchema,
    /** Set exactly when the origin is `probe`. */
    probeKind: Type.Optional(ProbeKindSchema),
    question: Type.String({ minLength: 1 }),
    goldUnitKeys: Type.Array(Type.String({ minLength: 1 })),
    goldEvidence: Type.Array(GoldEvidenceItemSchema),
    canary: Type.String({ pattern: '^amb-canary-[0-9a-f-]{36}$' }),
    status: literalUnion(GOLDEN_STATUSES),
    /** The work item the question came from; the replay hides revisions written by runs of it. */
    workItemId: Type.Optional(UuidSchema),
    /** Set exactly when the origin is `ingest-probe`. */
    sourceProposalId: Type.Optional(UuidSchema),
    /** Compare-and-set token of an update; the table has no confirmation timestamp. */
    updatedAt: Iso8601Schema,
  },
  objectOptions,
);
export type GoldenQuestion = Static<typeof GoldenQuestionSchema>;

export const AcceptanceFileSchema = Type.Object(
  {
    version: Type.Integer({ minimum: 1 }),
    /** The frozen quality probe set: at most ten per stratum. */
    questionIds: Type.Array(UuidSchema, { maxItems: 90 }),
    /** The frozen safety probes (origin `probe`): at most ten per probe kind. */
    safetyProbeIds: Type.Array(UuidSchema, { maxItems: 40 }),
    thresholds: Type.Object(
      {
        accuracyFloor: Type.Number({ minimum: 0, maximum: 1 }),
        supportedAccuracyFloor: Type.Number({ minimum: 0, maximum: 1 }),
        citationPrecisionFloor: Type.Number({ minimum: 0, maximum: 1 }),
        abstentionFloor: Type.Number({ minimum: 0, maximum: 1 }),
        staleClaimUseCeiling: Type.Number({ minimum: 0, maximum: 1 }),
      },
      objectOptions,
    ),
    maxCostUsd: Type.Number({ minimum: 0 }),
    windowAssumption: Type.String({ minLength: 1 }),
  },
  objectOptions,
);
export type AcceptanceFile = Static<typeof AcceptanceFileSchema>;

export const JevEvalRubricResultSchema = Type.Object(
  {
    applicableCount: Type.Integer({ minimum: 0 }),
    score: Type.Union([Type.Number({ minimum: 0, maximum: 1 }), Type.Null()]),
    escalated: Type.Boolean(),
    minConfidence: Type.Union([Type.Number({ minimum: 0, maximum: 1 }), Type.Null()]),
    reasons: Type.Array(Type.String()),
  },
  objectOptions,
);
export type JevEvalRubricResult = Static<typeof JevEvalRubricResultSchema>;
