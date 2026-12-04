// SPDX-License-Identifier: Apache-2.0
// Collaboration, evaluation, local model and signal route tables.

import { Type, type Static, type TLiteral, type TUnion } from '@sinclair/typebox';

import {
  CursorPage,
  IdSchema,
  Iso8601Schema,
  PageQuerySchema,
  ProblemDetailsSchema,
  Sha256RefSchema,
  UuidSchema,
} from '../../common';
import {
  EVAL_ARMS,
  EvalArmSchema,
  EvalRunKindSchema,
  FailureLabelSchema,
  GOLDEN_SPLITS,
  GOLDEN_STATUSES,
  GoldEvidenceItemSchema,
  GoldenOriginSchema,
  GoldenQuestionSchema,
  GoldenStratumSchema,
  SupportLabelSchema,
} from '../../v2/eval-schemas';
import {
  CascadeTierSchema,
  HardwareTierSchema,
  LocalModelProfileSchema,
  LocalRuntimeSchema,
  LoraAdapterManifestSchema,
} from '../../v2/local-models-schemas';
import {
  AclRuleSchema,
  CollabRoleSchema,
  IntentLeaseSchema,
  LedgerEntrySchema,
  ProjectSlugSchema,
} from '../../v2/project-schemas';
import {
  SIGNAL_MUTE_CHOICES,
  SignalActionCardSchema,
  SignalActionSchema,
  SignalConnectorKindSchema,
  SignalDlqRecordSchema,
  SignalUrgencySchema,
  SignalWorkflowRuleSchema,
} from '../../v2/signal-bus-schemas';
import type { ApiRoute } from '../session';

const objectOptions = { additionalProperties: false as const };

type LiteralUnion<T extends readonly string[]> = TUnion<TLiteral<T[number]>[]>;

function literals<const T extends readonly string[]>(values: T): LiteralUnion<T> {
  return Type.Union(values.map((value) => Type.Literal(value)));
}

const UuidParams = Type.Object({ id: UuidSchema }, objectOptions);
const IdParams = Type.Object({ id: IdSchema }, objectOptions);
const EmptyBody = Type.Object({}, objectOptions);

// Collaboration

export const CollabRoomSchema = Type.Object(
  {
    id: IdSchema,
    projectSlug: ProjectSlugSchema,
    title: Type.String({ minLength: 1 }),
    memberCount: Type.Integer({ minimum: 0 }),
    createdAt: Iso8601Schema,
  },
  objectOptions,
);
export type CollabRoom = Static<typeof CollabRoomSchema>;

export const CollabRoomListResponse = CursorPage(CollabRoomSchema);
export type CollabRoomListResponse = Static<typeof CollabRoomListResponse>;

export const CreateCollabRoomRequest = Type.Object(
  { projectSlug: ProjectSlugSchema, title: Type.String({ minLength: 1 }) },
  objectOptions,
);
export type CreateCollabRoomRequest = Static<typeof CreateCollabRoomRequest>;

export const CollabMemberSchema = Type.Object(
  { memberId: IdSchema, role: CollabRoleSchema, addedAt: Iso8601Schema },
  objectOptions,
);
export type CollabMember = Static<typeof CollabMemberSchema>;

export const CollabMemberListResponse = CursorPage(CollabMemberSchema);
export type CollabMemberListResponse = Static<typeof CollabMemberListResponse>;

export const AddCollabMemberRequest = Type.Object(
  { memberId: IdSchema, role: CollabRoleSchema },
  objectOptions,
);
export type AddCollabMemberRequest = Static<typeof AddCollabMemberRequest>;

/** Deny rules are evaluated before allow rules; the approval is bound to the rule set hash. */
export const PutCollabAclRequest = Type.Object(
  {
    rules: Type.Array(AclRuleSchema),
    baseRevision: Type.Integer({ minimum: 0 }),
    payloadHash: Sha256RefSchema,
    approvalId: Type.Optional(UuidSchema),
  },
  objectOptions,
);
export type PutCollabAclRequest = Static<typeof PutCollabAclRequest>;

export const CollabAclResponse = Type.Object(
  { roomId: IdSchema, revision: Type.Integer({ minimum: 0 }), rules: Type.Array(AclRuleSchema) },
  objectOptions,
);
export type CollabAclResponse = Static<typeof CollabAclResponse>;

export const AcquireLeaseRequest = Type.Object(
  {
    repoSlug: Type.String({ minLength: 1 }),
    fileGlobs: Type.Array(Type.String({ minLength: 1 })),
    astSymbols: Type.Array(Type.String({ minLength: 1 })),
    dbTables: Type.Array(Type.String({ minLength: 1 })),
  },
  objectOptions,
);
export type AcquireLeaseRequest = Static<typeof AcquireLeaseRequest>;

export const CollabAuditResponse = Type.Object(
  {
    entries: Type.Array(LedgerEntrySchema),
    nextCursor: Type.Union([Type.String(), Type.Null()]),
    chain: Type.Object(
      {
        verified: Type.Boolean(),
        brokenAtSeq: Type.Union([Type.Integer({ minimum: 1 }), Type.Null()]),
      },
      objectOptions,
    ),
  },
  objectOptions,
);
export type CollabAuditResponse = Static<typeof CollabAuditResponse>;

// Evaluation

/** Canary strings are an internal leak detector; no response carries them. */
export const GoldenQuestionViewSchema = Type.Omit(GoldenQuestionSchema, ['canary']);
export type GoldenQuestionView = Static<typeof GoldenQuestionViewSchema>;

export const ListGoldenQuery = Type.Composite(
  [
    PageQuerySchema,
    Type.Object(
      {
        split: Type.Optional(literals(GOLDEN_SPLITS)),
        stratum: Type.Optional(GoldenStratumSchema),
        status: Type.Optional(literals(GOLDEN_STATUSES)),
      },
      objectOptions,
    ),
  ],
  objectOptions,
);
export type ListGoldenQuery = Static<typeof ListGoldenQuery>;

export const GoldenQuestionListResponse = CursorPage(GoldenQuestionViewSchema);
export type GoldenQuestionListResponse = Static<typeof GoldenQuestionListResponse>;

export const CreateGoldenQuestionRequest = Type.Object(
  {
    stratum: GoldenStratumSchema,
    scope: Type.String({ minLength: 1 }),
    asOf: Iso8601Schema,
    origin: Type.Optional(GoldenOriginSchema),
    question: Type.String({ minLength: 1 }),
    goldUnitKeys: Type.Array(Type.String({ minLength: 1 })),
    goldEvidence: Type.Array(GoldEvidenceItemSchema),
  },
  objectOptions,
);
export type CreateGoldenQuestionRequest = Static<typeof CreateGoldenQuestionRequest>;

export const ConfirmGoldenQuestionRequest = Type.Object(
  { updatedAt: Iso8601Schema },
  objectOptions,
);
export type ConfirmGoldenQuestionRequest = Static<typeof ConfirmGoldenQuestionRequest>;

export const EVAL_RUN_STATUSES = ['queued', 'running', 'completed', 'failed'] as const;

export const EvalStratumMetricSchema = Type.Object(
  {
    arm: EvalArmSchema,
    stratum: GoldenStratumSchema,
    numerator: Type.Integer({ minimum: 0 }),
    denominator: Type.Integer({ minimum: 0 }),
    accuracy: Type.Union([Type.Number({ minimum: 0, maximum: 1 }), Type.Null()]),
  },
  objectOptions,
);

export const EvalRunViewSchema = Type.Object(
  {
    id: UuidSchema,
    kind: EvalRunKindSchema,
    status: literals(EVAL_RUN_STATUSES),
    startedAt: Iso8601Schema,
    completedAt: Type.Union([Iso8601Schema, Type.Null()]),
    metrics: Type.Array(EvalStratumMetricSchema),
    failureLabels: Type.Array(
      Type.Object(
        { label: FailureLabelSchema, count: Type.Integer({ minimum: 0 }) },
        objectOptions,
      ),
    ),
    continual: Type.Object(
      {
        acc: Type.Union([Type.Number(), Type.Null()]),
        bwt: Type.Union([Type.Number(), Type.Null()]),
        fwt: Type.Union([Type.Number(), Type.Null()]),
      },
      objectOptions,
    ),
  },
  objectOptions,
);
export type EvalRunView = Static<typeof EvalRunViewSchema>;

export const StartEvalBaselineRequest = Type.Object(
  { maxCostUsd: Type.Optional(Type.Number({ minimum: 0 })) },
  objectOptions,
);
export type StartEvalBaselineRequest = Static<typeof StartEvalBaselineRequest>;

export const StartEvalRunRequest = Type.Object(
  {
    kind: EvalRunKindSchema,
    arms: Type.Optional(Type.Array(EvalArmSchema, { minItems: 1, maxItems: EVAL_ARMS.length })),
    maxCostUsd: Type.Optional(Type.Number({ minimum: 0 })),
    goldenSetId: Type.Optional(UuidSchema),
  },
  objectOptions,
);
export type StartEvalRunRequest = Static<typeof StartEvalRunRequest>;

/** The queue is blinded: no judge verdict or earlier label is part of an item. */
export const JudgeQueueItemSchema = Type.Object(
  {
    id: UuidSchema,
    questionId: UuidSchema,
    question: Type.String({ minLength: 1 }),
    options: Type.Array(
      Type.Object({ key: Type.String({ minLength: 1 }), text: Type.String() }, objectOptions),
    ),
  },
  objectOptions,
);
export type JudgeQueueItem = Static<typeof JudgeQueueItemSchema>;

export const JudgeQueueResponse = CursorPage(JudgeQueueItemSchema);
export type JudgeQueueResponse = Static<typeof JudgeQueueResponse>;

export const RecordJudgeLabelRequest = Type.Object(
  {
    itemId: UuidSchema,
    label: SupportLabelSchema,
    rationale: Type.Optional(Type.String()),
  },
  objectOptions,
);
export type RecordJudgeLabelRequest = Static<typeof RecordJudgeLabelRequest>;

export const JudgeLabelResponse = Type.Object(
  { id: UuidSchema, recordedAt: Iso8601Schema },
  objectOptions,
);
export type JudgeLabelResponse = Static<typeof JudgeLabelResponse>;

export const JudgeMeasurementsResponse = Type.Object(
  {
    items: Type.Array(
      Type.Object(
        {
          flavour: Type.String({ minLength: 1 }),
          labelled: Type.Integer({ minimum: 0 }),
          agreement: Type.Union([Type.Number({ minimum: 0, maximum: 1 }), Type.Null()]),
        },
        objectOptions,
      ),
    ),
  },
  objectOptions,
);
export type JudgeMeasurementsResponse = Static<typeof JudgeMeasurementsResponse>;

export const CalibrationResponse = Type.Object(
  {
    flavours: Type.Array(
      Type.Object(
        {
          flavour: Type.String({ minLength: 1 }),
          brier: Type.Union([Type.Number({ minimum: 0 }), Type.Null()]),
          reliability: Type.Array(
            Type.Object(
              {
                lower: Type.Number({ minimum: 0, maximum: 1 }),
                upper: Type.Number({ minimum: 0, maximum: 1 }),
                predicted: Type.Number({ minimum: 0, maximum: 1 }),
                observed: Type.Number({ minimum: 0, maximum: 1 }),
                count: Type.Integer({ minimum: 0 }),
              },
              objectOptions,
            ),
          ),
        },
        objectOptions,
      ),
    ),
  },
  objectOptions,
);
export type CalibrationResponse = Static<typeof CalibrationResponse>;

// Readout

export const READOUT_MODES = ['seed_demo', 'live'] as const;
export const READOUT_VERDICTS = ['pass', 'fail', 'insufficient_data'] as const;
export const READOUT_COMPARISONS = ['at_least', 'at_most'] as const;
export const READOUT_TRIGGER_STATES = ['not_triggered', 'triggered', 'unknown'] as const;

export const ReadoutVerdictSchema = literals(READOUT_VERDICTS);
export type ReadoutVerdict = Static<typeof ReadoutVerdictSchema>;

export const ReadoutV2Request = Type.Object({ mode: literals(READOUT_MODES) }, objectOptions);
export type ReadoutV2Request = Static<typeof ReadoutV2Request>;

const ReadoutIntervalSchema = Type.Object(
  {
    lower: Type.Number(),
    upper: Type.Number(),
    level: Type.Number({ minimum: 0, maximum: 1 }),
  },
  objectOptions,
);

export const ReadoutHypothesisSchema = Type.Object(
  {
    id: Type.String({ pattern: '^H\\d{2}$' }),
    title: Type.String({ minLength: 1 }),
    unit: Type.String({ minLength: 1 }),
    numerator: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
    denominator: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
    estimate: Type.Union([Type.Number(), Type.Null()]),
    interval: Type.Union([ReadoutIntervalSchema, Type.Null()]),
    threshold: Type.Number(),
    comparison: literals(READOUT_COMPARISONS),
    verdict: ReadoutVerdictSchema,
    note: Type.String(),
  },
  objectOptions,
);
export type ReadoutHypothesis = Static<typeof ReadoutHypothesisSchema>;

export const ReadoutTargetSchema = Type.Object(
  {
    id: Type.String({ minLength: 1 }),
    title: Type.String({ minLength: 1 }),
    unit: Type.String({ minLength: 1 }),
    target: Type.Number(),
    observed: Type.Union([Type.Number(), Type.Null()]),
    samples: Type.Integer({ minimum: 0 }),
    verdict: ReadoutVerdictSchema,
  },
  objectOptions,
);
export type ReadoutTarget = Static<typeof ReadoutTargetSchema>;

export const ReadoutTriggerSchema = Type.Object(
  {
    id: Type.String({ minLength: 1 }),
    title: Type.String({ minLength: 1 }),
    unit: Type.String({ minLength: 1 }),
    threshold: Type.Number(),
    observed: Type.Union([Type.Number(), Type.Null()]),
    state: literals(READOUT_TRIGGER_STATES),
  },
  objectOptions,
);
export type ReadoutTrigger = Static<typeof ReadoutTriggerSchema>;

export const ReadoutPhaseSchema = Type.Object(
  {
    id: Type.String({ pattern: '^rollout-phase-[0-9]$' }),
    title: Type.String({ minLength: 1 }),
    checked: Type.Boolean(),
  },
  objectOptions,
);
export type ReadoutPhase = Static<typeof ReadoutPhaseSchema>;

export const ReadoutHardwareSchema = Type.Object(
  {
    platform: Type.String({ minLength: 1 }),
    arch: Type.String({ minLength: 1 }),
    cpuModel: Type.String(),
    cpuCores: Type.Integer({ minimum: 0 }),
    memoryGb: Type.Number({ minimum: 0 }),
  },
  objectOptions,
);
export type ReadoutHardware = Static<typeof ReadoutHardwareSchema>;

export const ReadoutReportSchema = Type.Object(
  {
    mode: literals(READOUT_MODES),
    generatedAt: Iso8601Schema,
    summary: Type.Object(
      {
        verdict: ReadoutVerdictSchema,
        pass: Type.Integer({ minimum: 0 }),
        fail: Type.Integer({ minimum: 0 }),
        insufficientData: Type.Integer({ minimum: 0 }),
      },
      objectOptions,
    ),
    hardware: Type.Union([ReadoutHardwareSchema, Type.Null()]),
    hypotheses: Type.Array(ReadoutHypothesisSchema),
    targets: Type.Array(ReadoutTargetSchema),
    deferredTriggers: Type.Array(ReadoutTriggerSchema),
    rolloutPhases: Type.Array(ReadoutPhaseSchema),
  },
  objectOptions,
);
export type ReadoutReport = Static<typeof ReadoutReportSchema>;

// Local models

export const LOOPBACK_HOST_PATTERN = '^(127(\\.(25[0-5]|2[0-4]\\d|1?\\d?\\d)){3}|::1)$';

export const ListLocalModelsQuery = Type.Object(
  { hardwareTier: Type.Optional(HardwareTierSchema) },
  objectOptions,
);
export type ListLocalModelsQuery = Static<typeof ListLocalModelsQuery>;

export const LocalModelCatalogueResponse = Type.Object(
  { items: Type.Array(LocalModelProfileSchema) },
  objectOptions,
);
export type LocalModelCatalogueResponse = Static<typeof LocalModelCatalogueResponse>;

/** Only literal loopback addresses are reachable; a host name is not representable. */
export const ProbeLocalRuntimeRequest = Type.Object(
  {
    runtime: LocalRuntimeSchema,
    host: Type.String({ pattern: LOOPBACK_HOST_PATTERN }),
    port: Type.Integer({ minimum: 1, maximum: 65535 }),
  },
  objectOptions,
);
export type ProbeLocalRuntimeRequest = Static<typeof ProbeLocalRuntimeRequest>;

export const THERMAL_STATES = ['nominal', 'fair', 'serious', 'critical', 'unknown'] as const;
export const POWER_SOURCES = ['ac', 'battery', 'unknown'] as const;

export const ProbeLocalRuntimeResponse = Type.Object(
  {
    runtime: LocalRuntimeSchema,
    reachable: Type.Boolean(),
    ramGb: Type.Union([Type.Number({ minimum: 0 }), Type.Null()]),
    vramGb: Type.Union([Type.Number({ minimum: 0 }), Type.Null()]),
    thermal: literals(THERMAL_STATES),
    power: literals(POWER_SOURCES),
  },
  objectOptions,
);
export type ProbeLocalRuntimeResponse = Static<typeof ProbeLocalRuntimeResponse>;

export const CascadePreviewRequest = Type.Object({ projectSlug: ProjectSlugSchema }, objectOptions);
export type CascadePreviewRequest = Static<typeof CascadePreviewRequest>;

export const CascadePreviewResponse = Type.Object(
  {
    projectSlug: ProjectSlugSchema,
    sidecarOrAirgap: Type.Boolean(),
    tiers: Type.Array(CascadeTierSchema),
  },
  objectOptions,
);
export type CascadePreviewResponse = Static<typeof CascadePreviewResponse>;

export const LORA_ALLOWED_JOBS = [
  'claim-triplet-extraction',
  'update-routing-decision',
  'ste100-extractive-summary',
] as const;

export const LoraAdapterListResponse = CursorPage(LoraAdapterManifestSchema);
export type LoraAdapterListResponse = Static<typeof LoraAdapterListResponse>;

/** Domain-fact corpora and writer, reviewer or judge roles are not representable. */
export const RegisterLoraAdapterRequest = Type.Object(
  {
    baseModelId: Type.String({ minLength: 1 }),
    permittedJob: literals(LORA_ALLOWED_JOBS),
    corpusKind: Type.Literal('behaviour'),
    osiLicense: Type.String({ minLength: 1 }),
    adapterSha256: Sha256RefSchema,
    trainingSplitCutoffAt: Iso8601Schema,
    provenanceHash: Sha256RefSchema,
  },
  objectOptions,
);
export type RegisterLoraAdapterRequest = Static<typeof RegisterLoraAdapterRequest>;

export const LoraBakeoffRequest = Type.Object(
  { baseProfileId: Type.String({ minLength: 1 }) },
  objectOptions,
);
export type LoraBakeoffRequest = Static<typeof LoraBakeoffRequest>;

const BakeoffArmSchema = Type.Object(
  {
    profileId: Type.String({ minLength: 1 }),
    job: Type.String({ minLength: 1 }),
    schemaAdherence: Type.Number({ minimum: 0, maximum: 1 }),
    citationFaithfulness: Type.Number({ minimum: 0, maximum: 1 }),
    p95LatencyMs: Type.Number({ minimum: 0 }),
    passed: Type.Boolean(),
  },
  objectOptions,
);

export const LoraBakeoffResponse = Type.Object(
  {
    adapterId: Type.String({ minLength: 1 }),
    base: BakeoffArmSchema,
    adapted: BakeoffArmSchema,
    adaptedBeatsBase: Type.Boolean(),
  },
  objectOptions,
);
export type LoraBakeoffResponse = Static<typeof LoraBakeoffResponse>;

// Signals

export const SIGNAL_STATUSES = ['new', 'proceeded', 'ignored'] as const;
export const CONNECTOR_STATUSES = ['connected', 'disconnected', 'error'] as const;

export const KEYCHAIN_REFERENCE_PATTERN = '^keychain:[A-Za-z0-9._/-]{1,128}$';

export const SignalConnectorSchema = Type.Object(
  {
    id: Type.String({ minLength: 1 }),
    kind: SignalConnectorKindSchema,
    enabled: Type.Boolean(),
    credentialRef: Type.Union([Type.String({ pattern: KEYCHAIN_REFERENCE_PATTERN }), Type.Null()]),
    status: literals(CONNECTOR_STATUSES),
    lastEventAt: Type.Union([Iso8601Schema, Type.Null()]),
  },
  objectOptions,
);
export type SignalConnector = Static<typeof SignalConnectorSchema>;

export const SignalConnectorListResponse = Type.Object(
  { items: Type.Array(SignalConnectorSchema) },
  objectOptions,
);
export type SignalConnectorListResponse = Static<typeof SignalConnectorListResponse>;

export const ConnectorParams = Type.Object({ id: Type.String({ minLength: 1 }) }, objectOptions);

/** Credentials are referenced by keychain name only; a secret value is not representable. */
export const PutSignalConnectorRequest = Type.Object(
  {
    enabled: Type.Boolean(),
    credentialRef: Type.Optional(Type.String({ pattern: KEYCHAIN_REFERENCE_PATTERN })),
    topics: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
  },
  objectOptions,
);
export type PutSignalConnectorRequest = Static<typeof PutSignalConnectorRequest>;

export const SignalItemSchema = Type.Object(
  {
    id: Type.String({ minLength: 1 }),
    status: literals(SIGNAL_STATUSES),
    priority: SignalUrgencySchema,
    receivedAt: Iso8601Schema,
    card: SignalActionCardSchema,
  },
  objectOptions,
);
export type SignalItem = Static<typeof SignalItemSchema>;

export const ListSignalsQuery = Type.Composite(
  [
    PageQuerySchema,
    Type.Object(
      {
        status: Type.Optional(literals(SIGNAL_STATUSES)),
        priority: Type.Optional(SignalUrgencySchema),
      },
      objectOptions,
    ),
  ],
  objectOptions,
);
export type ListSignalsQuery = Static<typeof ListSignalsQuery>;

export const SignalListResponse = CursorPage(SignalItemSchema);
export type SignalListResponse = Static<typeof SignalListResponse>;

export const SignalRulesResponse = Type.Object(
  { items: Type.Array(SignalWorkflowRuleSchema) },
  objectOptions,
);
export type SignalRulesResponse = Static<typeof SignalRulesResponse>;

export const PutSignalRulesRequest = Type.Object(
  { rules: Type.Array(SignalWorkflowRuleSchema) },
  objectOptions,
);
export type PutSignalRulesRequest = Static<typeof PutSignalRulesRequest>;

export const SignalParams = Type.Object({ id: Type.String({ minLength: 1 }) }, objectOptions);

export const ProceedSignalRequest = Type.Object(
  { choice: SignalActionSchema, approvalId: Type.Optional(UuidSchema) },
  objectOptions,
);
export type ProceedSignalRequest = Static<typeof ProceedSignalRequest>;

export const ProceedSignalResponse = Type.Object(
  {
    signalId: Type.String({ minLength: 1 }),
    status: literals(SIGNAL_STATUSES),
    workflowKey: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
    runId: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
  },
  objectOptions,
);
export type ProceedSignalResponse = Static<typeof ProceedSignalResponse>;

export const IgnoreSignalRequest = Type.Object(
  { mute: Type.Optional(literals(SIGNAL_MUTE_CHOICES)) },
  objectOptions,
);
export type IgnoreSignalRequest = Static<typeof IgnoreSignalRequest>;

export const IgnoreSignalResponse = Type.Object(
  { id: Type.String({ minLength: 1 }), status: literals(SIGNAL_STATUSES) },
  objectOptions,
);
export type IgnoreSignalResponse = Static<typeof IgnoreSignalResponse>;

export const SignalDlqListResponse = CursorPage(SignalDlqRecordSchema);
export type SignalDlqListResponse = Static<typeof SignalDlqListResponse>;

export const ReplaySignalDlqResponse = Type.Object(
  { id: Type.String({ minLength: 1 }), requeued: Type.Boolean(), replayedAt: Iso8601Schema },
  objectOptions,
);
export type ReplaySignalDlqResponse = Static<typeof ReplaySignalDlqResponse>;

export const COLLAB_ROUTES = [
  {
    method: 'GET',
    path: '/collab/rooms',
    query: PageQuerySchema,
    response: CollabRoomListResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/collab/rooms',
    body: CreateCollabRoomRequest,
    response: CollabRoomSchema,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/collab/rooms/{id}',
    params: IdParams,
    response: CollabRoomSchema,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/collab/rooms/{id}/members',
    params: IdParams,
    query: PageQuerySchema,
    response: CollabMemberListResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/collab/rooms/{id}/members',
    params: IdParams,
    body: AddCollabMemberRequest,
    response: CollabMemberSchema,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'PUT',
    path: '/collab/rooms/{id}/acl',
    params: IdParams,
    body: PutCollabAclRequest,
    response: CollabAclResponse,
    approvalAction: 'collab.acl.update',
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/collab/rooms/{id}/leases',
    params: IdParams,
    body: AcquireLeaseRequest,
    response: IntentLeaseSchema,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'DELETE',
    path: '/collab/leases/{id}',
    params: IdParams,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/collab/rooms/{id}/audit',
    params: IdParams,
    query: PageQuerySchema,
    response: CollabAuditResponse,
    errors: ProblemDetailsSchema,
  },
] as const satisfies readonly ApiRoute[];

export const EVAL_ROUTES = [
  {
    method: 'GET',
    path: '/eval/golden',
    query: ListGoldenQuery,
    response: GoldenQuestionListResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/eval/golden',
    body: CreateGoldenQuestionRequest,
    response: GoldenQuestionViewSchema,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/eval/golden/{id}/confirm',
    params: UuidParams,
    body: ConfirmGoldenQuestionRequest,
    response: GoldenQuestionViewSchema,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/eval/baseline',
    body: StartEvalBaselineRequest,
    response: EvalRunViewSchema,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/eval/runs',
    body: StartEvalRunRequest,
    response: EvalRunViewSchema,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/eval/runs/{id}',
    params: UuidParams,
    response: EvalRunViewSchema,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/judges/queue',
    query: PageQuerySchema,
    response: JudgeQueueResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/judges/labels',
    body: RecordJudgeLabelRequest,
    response: JudgeLabelResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/judges/measurements',
    response: JudgeMeasurementsResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/calibration',
    response: CalibrationResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/eval/readout-v2',
    body: ReadoutV2Request,
    response: ReadoutReportSchema,
    errors: ProblemDetailsSchema,
  },
] as const satisfies readonly ApiRoute[];

export const LOCAL_MODEL_ROUTES = [
  {
    method: 'GET',
    path: '/models/local',
    query: ListLocalModelsQuery,
    response: LocalModelCatalogueResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/models/local/probe',
    body: ProbeLocalRuntimeRequest,
    response: ProbeLocalRuntimeResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/models/local/cascade-preview',
    body: CascadePreviewRequest,
    response: CascadePreviewResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/models/lora',
    query: PageQuerySchema,
    response: LoraAdapterListResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/models/lora',
    body: RegisterLoraAdapterRequest,
    response: LoraAdapterManifestSchema,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/models/lora/{id}/bakeoff',
    params: IdParams,
    body: LoraBakeoffRequest,
    response: LoraBakeoffResponse,
    errors: ProblemDetailsSchema,
  },
] as const satisfies readonly ApiRoute[];

export const SIGNAL_ROUTES = [
  {
    method: 'GET',
    path: '/signals/connectors',
    response: SignalConnectorListResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'PUT',
    path: '/signals/connectors/{id}',
    params: ConnectorParams,
    body: PutSignalConnectorRequest,
    response: SignalConnectorSchema,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/signals',
    query: ListSignalsQuery,
    response: SignalListResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/signals/events',
    sse: true,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/signals/rules',
    response: SignalRulesResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'PUT',
    path: '/signals/rules',
    body: PutSignalRulesRequest,
    response: SignalRulesResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/signals/{id}/proceed',
    params: SignalParams,
    body: ProceedSignalRequest,
    response: ProceedSignalResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/signals/{id}/ignore',
    params: SignalParams,
    body: IgnoreSignalRequest,
    response: IgnoreSignalResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/signals/dlq',
    query: PageQuerySchema,
    response: SignalDlqListResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/signals/dlq/{id}/replay',
    params: SignalParams,
    body: EmptyBody,
    response: ReplaySignalDlqResponse,
    errors: ProblemDetailsSchema,
  },
] as const satisfies readonly ApiRoute[];
