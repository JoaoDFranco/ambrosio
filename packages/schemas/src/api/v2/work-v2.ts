// SPDX-License-Identifier: Apache-2.0
// Harness, routing, self-improvement, EGM, verification cockpit, debate arena and code hover
// route tables.

import { Type, type Static, type TLiteral, type TUnion } from '@sinclair/typebox';

import {
  Iso8601Schema,
  ProblemDetailsSchema,
  Sha256RefSchema,
  UuidSchema,
  HarnessKindSchema,
} from '../../common';
import {
  HarnessArtifactBundleSchema,
  HarnessProbeResultSchema,
  ModelFamilyRefSchema as ModelFamilyRefWithId,
  ModelRoleSchema,
  ReasoningTierSchema,
  RelativePathSchema,
} from '../../v2/harness-schemas';
import { HoverCodeExplainerPayloadSchema } from '../../v2/hover-explainer-v2';
import { GroundTruthShaSchema } from '../../v2/proposal-v2';
import type { ApiRoute } from '../session';

const objectOptions = { additionalProperties: false as const };

type LiteralUnion<T extends readonly string[]> = TUnion<TLiteral<T[number]>[]>;

function literals<const T extends readonly string[]>(values: T): LiteralUnion<T> {
  return Type.Union(values.map((value) => Type.Literal(value)));
}

/** The same shape as the shared family reference without its schema id, so one response can carry it twice. */
const ModelFamilyRefSchema = Type.Object(ModelFamilyRefWithId.properties, objectOptions);

const IdParams = Type.Object({ id: UuidSchema }, objectOptions);
const SpecSha256Schema = Type.String({ pattern: '^[0-9a-f]{64}$' });

export const HarnessDiscoveryResponse = Type.Object(
  { items: Type.Array(HarnessProbeResultSchema) },
  objectOptions,
);
export type HarnessDiscoveryResponse = Static<typeof HarnessDiscoveryResponse>;

export const ImportHarnessArtifactsRequest = Type.Object(
  { from: HarnessKindSchema, path: RelativePathSchema },
  objectOptions,
);
export type ImportHarnessArtifactsRequest = Static<typeof ImportHarnessArtifactsRequest>;

const RoutingAssignmentSchema = Type.Object(
  {
    role: ModelRoleSchema,
    reasoningTier: ReasoningTierSchema,
    family: ModelFamilyRefSchema,
  },
  objectOptions,
);

export const RoutingPolicyResponse = Type.Object(
  {
    airgapped: Type.Boolean(),
    sidecar: Type.Boolean(),
    rules: Type.Array(
      Type.Object(
        { capability: Type.String({ minLength: 1 }), assignment: RoutingAssignmentSchema },
        objectOptions,
      ),
    ),
  },
  objectOptions,
);
export type RoutingPolicyResponse = Static<typeof RoutingPolicyResponse>;

export const PreviewRoutingRequest = Type.Object(
  { capability: Type.String({ minLength: 1 }) },
  objectOptions,
);
export type PreviewRoutingRequest = Static<typeof PreviewRoutingRequest>;

export const RoutingPreviewResponse = Type.Object(
  {
    capability: Type.String({ minLength: 1 }),
    localOnly: Type.Boolean(),
    author: RoutingAssignmentSchema,
    critic: Type.Union([RoutingAssignmentSchema, Type.Null()]),
    banners: Type.Array(Type.String()),
  },
  objectOptions,
);
export type RoutingPreviewResponse = Static<typeof RoutingPreviewResponse>;

export const HARNESS_ROUTES = [
  {
    method: 'GET',
    path: '/harnesses',
    response: HarnessDiscoveryResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/harnesses/probe',
    response: HarnessDiscoveryResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/harnesses/import',
    body: ImportHarnessArtifactsRequest,
    response: HarnessArtifactBundleSchema,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/routing/policy',
    response: RoutingPolicyResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/routing/preview',
    body: PreviewRoutingRequest,
    response: RoutingPreviewResponse,
    errors: ProblemDetailsSchema,
  },
] as const satisfies readonly ApiRoute[];

export const SELF_IMPROVEMENT_CHECKBOX_KEYS = [
  'suggestSkills',
  'suggestSensors',
  'suggestShellAliases',
  'suggestHooks',
  'autoRunTier3Harbor',
] as const;
export type SelfImprovementCheckboxKey = (typeof SELF_IMPROVEMENT_CHECKBOX_KEYS)[number];

export const SelfImprovementMatrixSchema = Type.Object(
  {
    suggestSkills: Type.Boolean(),
    suggestSensors: Type.Boolean(),
    suggestShellAliases: Type.Boolean(),
    suggestHooks: Type.Boolean(),
    autoRunTier3Harbor: Type.Boolean(),
  },
  objectOptions,
);
export type SelfImprovementMatrix = Static<typeof SelfImprovementMatrixSchema>;

/** Mined workflow pattern: normalised command shapes only, never raw arguments. */
export const MinedPatternSchema = Type.Object(
  {
    patternKey: Type.String({ minLength: 1 }),
    steps: Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }),
    support: Type.Integer({ minimum: 4 }),
    distinctDays: Type.Integer({ minimum: 2 }),
  },
  objectOptions,
);
export type MinedPatternView = Static<typeof MinedPatternSchema>;

export const MinedPatternListResponse = Type.Object(
  { items: Type.Array(MinedPatternSchema) },
  objectOptions,
);
export type MinedPatternListResponse = Static<typeof MinedPatternListResponse>;

export const SHELL_ALIAS_NAME_SCHEMA_PATTERN = '^[a-z][a-z0-9_-]{0,31}$';

export const ShellExportRequest = Type.Object(
  {
    proposalId: UuidSchema,
    entries: Type.Array(
      Type.Object(
        {
          name: Type.String({ pattern: SHELL_ALIAS_NAME_SCHEMA_PATTERN }),
          body: Type.String({ minLength: 1 }),
        },
        objectOptions,
      ),
      { minItems: 1 },
    ),
    approvalId: Type.Optional(UuidSchema),
  },
  objectOptions,
);
export type ShellExportRequest = Static<typeof ShellExportRequest>;

export const ShellExportResponse = Type.Object(
  {
    relativePath: RelativePathSchema,
    sourceSnippet: Type.String({ minLength: 1 }),
  },
  objectOptions,
);
export type ShellExportResponse = Static<typeof ShellExportResponse>;

export const AutomationBreakerSchema = Type.Object(
  {
    automationId: Type.String({ minLength: 1 }),
    failures: Type.Integer({ minimum: 0 }),
    windowDays: Type.Integer({ minimum: 1 }),
    suspended: Type.Boolean(),
    reason: Type.Union([Type.String(), Type.Null()]),
  },
  objectOptions,
);
export type AutomationBreaker = Static<typeof AutomationBreakerSchema>;

export const AutomationBreakerListResponse = Type.Object(
  { items: Type.Array(AutomationBreakerSchema) },
  objectOptions,
);
export type AutomationBreakerListResponse = Static<typeof AutomationBreakerListResponse>;

export const SELF_IMPROVEMENT_ROUTES = [
  {
    method: 'GET',
    path: '/self-improvement/matrix',
    response: SelfImprovementMatrixSchema,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'PUT',
    path: '/self-improvement/matrix',
    body: SelfImprovementMatrixSchema,
    response: SelfImprovementMatrixSchema,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/self-improvement/patterns',
    response: MinedPatternListResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/self-improvement/shell-export',
    body: ShellExportRequest,
    response: ShellExportResponse,
    approvalAction: 'shell.export',
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/self-improvement/breakers',
    response: AutomationBreakerListResponse,
    errors: ProblemDetailsSchema,
  },
] as const satisfies readonly ApiRoute[];

export const EGM_COMMANDS = ['bootstrap', 'brainstorm', 'draft', 'review', 'resolve'] as const;
export type EgmCommand = (typeof EGM_COMMANDS)[number];
export const EgmCommandSchema = literals(EGM_COMMANDS);

export const EgmCommandParams = Type.Object({ command: EgmCommandSchema }, objectOptions);
export type EgmCommandParams = Static<typeof EgmCommandParams>;

export const EGM_DECISION_OUTCOME_VALUES = ['accepted', 'rejected', 'amended'] as const;

export const EgmBootstrapRequest = Type.Object(
  { workItemId: UuidSchema, repoSlug: Type.String({ minLength: 1 }) },
  objectOptions,
);
export const EgmBrainstormRequest = Type.Object(
  { sessionId: UuidSchema, prompt: Type.String({ minLength: 1 }) },
  objectOptions,
);
export const EgmDraftRequest = Type.Object({ sessionId: UuidSchema }, objectOptions);
export const EgmReviewRequest = Type.Object(
  {
    sessionId: UuidSchema,
    specMarkdown: Type.String({ minLength: 1 }),
    targetRepoFiles: Type.Array(RelativePathSchema, { minItems: 1, maxItems: 200 }),
  },
  objectOptions,
);
export const EgmResolveRequest = Type.Object(
  {
    sessionId: UuidSchema,
    specSha256: SpecSha256Schema,
    decisions: Type.Array(
      Type.Object(
        {
          findingId: Type.String({ minLength: 1 }),
          outcome: literals(EGM_DECISION_OUTCOME_VALUES),
          note: Type.Optional(Type.String()),
        },
        objectOptions,
      ),
    ),
  },
  objectOptions,
);

/** One body shape per command; the handler checks the shape against the command in the path. */
export const EgmCommandRequest = Type.Union([
  EgmBootstrapRequest,
  EgmBrainstormRequest,
  EgmDraftRequest,
  EgmReviewRequest,
  EgmResolveRequest,
]);
export type EgmCommandRequest = Static<typeof EgmCommandRequest>;

export const EGM_JOB_STATUSES = ['queued', 'running', 'succeeded', 'failed'] as const;
export type EgmJobStatus = (typeof EGM_JOB_STATUSES)[number];

export const EgmJobResponse = Type.Object(
  {
    id: UuidSchema,
    command: EgmCommandSchema,
    status: literals(EGM_JOB_STATUSES),
    sessionId: Type.Union([UuidSchema, Type.Null()]),
    createdAt: Iso8601Schema,
    completedAt: Type.Union([Iso8601Schema, Type.Null()]),
    errorCode: Type.Union([Type.String(), Type.Null()]),
  },
  objectOptions,
);
export type EgmJobResponse = Static<typeof EgmJobResponse>;

export const EGM_JOB_EVENT_TYPES = ['started', 'stage', 'finding', 'completed', 'failed'] as const;
export type EgmJobEventType = (typeof EGM_JOB_EVENT_TYPES)[number];

export const EgmJobEvent = Type.Object(
  {
    type: literals(EGM_JOB_EVENT_TYPES),
    jobId: UuidSchema,
    detail: Type.Optional(Type.String()),
  },
  objectOptions,
);
export type EgmJobEvent = Static<typeof EgmJobEvent>;

export const EgmDriftReportQuery = Type.Object({ specSha: SpecSha256Schema }, objectOptions);
export type EgmDriftReportQuery = Static<typeof EgmDriftReportQuery>;

const EGM_SYMBOL_KINDS = ['function', 'class', 'type', 'constant', 'endpoint'] as const;

export const EgmDriftEntrySchema = Type.Union([
  Type.Object(
    {
      kind: Type.Literal('unimplemented'),
      clauseId: Type.String({ minLength: 1 }),
      missingSymbols: Type.Array(Type.String({ minLength: 1 })),
    },
    objectOptions,
  ),
  Type.Object(
    {
      kind: Type.Literal('undocumented_scope'),
      symbol: Type.String({ minLength: 1 }),
      symbolKind: literals(EGM_SYMBOL_KINDS),
      path: Type.Optional(Type.String({ minLength: 1 })),
    },
    objectOptions,
  ),
]);
export type EgmDriftEntryView = Static<typeof EgmDriftEntrySchema>;

export const EgmDriftReportResponse = Type.Object(
  { specSha256: SpecSha256Schema, entries: Type.Array(EgmDriftEntrySchema) },
  objectOptions,
);
export type EgmDriftReportResponse = Static<typeof EgmDriftReportResponse>;

export const EgmJobParams = IdParams;

export const EGM_ROUTES = [
  {
    method: 'POST',
    path: '/egm/{command}',
    params: EgmCommandParams,
    body: EgmCommandRequest,
    response: EgmJobResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/egm/jobs/{id}',
    params: EgmJobParams,
    response: EgmJobResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/egm/jobs/{id}/events',
    params: EgmJobParams,
    response: EgmJobEvent,
    sse: true,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/egm/drift-report',
    query: EgmDriftReportQuery,
    response: EgmDriftReportResponse,
    errors: ProblemDetailsSchema,
  },
] as const satisfies readonly ApiRoute[];

export const COCKPIT_MODES = ['claim_vs_code', 'doc_vs_schema', 'artifact_vs_source'] as const;
export type CockpitModeValue = (typeof COCKPIT_MODES)[number];
export const CockpitModeSchema = literals(COCKPIT_MODES);

export const COCKPIT_BADGE_KINDS = [
  'symbol_exists',
  'signature_matches',
  'unreferenced_claim',
  'column_known',
  'type_matches',
  'partition_matches',
  'grain_matches',
  'quote_found',
] as const;

export const CockpitSessionQuery = Type.Object({ mode: CockpitModeSchema }, objectOptions);
export type CockpitSessionQuery = Static<typeof CockpitSessionQuery>;

const CockpitSpanSchema = Type.Union([
  Type.Object(
    {
      kind: Type.Literal('lines'),
      startLine: Type.Integer({ minimum: 0 }),
      endLine: Type.Integer({ minimum: 0 }),
    },
    objectOptions,
  ),
  Type.Object(
    { kind: Type.Literal('columns'), columns: Type.Array(Type.String({ minLength: 1 })) },
    objectOptions,
  ),
  Type.Object(
    {
      kind: Type.Literal('quote'),
      start: Type.Integer({ minimum: 0 }),
      end: Type.Integer({ minimum: 0 }),
    },
    objectOptions,
  ),
]);

export const CockpitClaimSchema = Type.Object(
  {
    claimId: Type.String({ minLength: 1 }),
    sentenceIndex: Type.Integer({ minimum: 0 }),
    text: Type.String(),
    badges: Type.Array(
      Type.Object({ kind: literals(COCKPIT_BADGE_KINDS), passed: Type.Boolean() }, objectOptions),
    ),
    span: Type.Union([CockpitSpanSchema, Type.Null()]),
  },
  objectOptions,
);
export type CockpitClaim = Static<typeof CockpitClaimSchema>;

export const CockpitSessionResponse = Type.Object(
  {
    mode: CockpitModeSchema,
    subjectId: Type.String({ minLength: 1 }),
    baseRev: Type.Integer({ minimum: 0 }),
    payloadHash: Sha256RefSchema,
    groundTruthSha: GroundTruthShaSchema,
    claims: Type.Array(CockpitClaimSchema),
  },
  objectOptions,
);
export type CockpitSessionResponse = Static<typeof CockpitSessionResponse>;

export const COCKPIT_VERDICT_ACTIONS = ['verify', 'dispute', 'dispatch_fixer'] as const;

export const CockpitVerdictRequest = Type.Object(
  {
    mode: CockpitModeSchema,
    claimId: Type.String({ minLength: 1 }),
    verdict: literals(COCKPIT_VERDICT_ACTIONS),
    baseRev: Type.Integer({ minimum: 0 }),
    payloadHash: Sha256RefSchema,
    groundTruthSha: GroundTruthShaSchema,
    correction: Type.Optional(Type.String({ minLength: 1 })),
  },
  objectOptions,
);
export type CockpitVerdictRequest = Static<typeof CockpitVerdictRequest>;

export const CockpitVerdictResponse = Type.Object(
  { outcome: literals(['recorded', 'correction_proposed', 'fixer_dispatched'] as const) },
  objectOptions,
);
export type CockpitVerdictResponse = Static<typeof CockpitVerdictResponse>;

export const DEBATE_MAX_ROUNDS_VALUE = 3;
export const DEBATE_REFEREE_ACTIONS = [
  'agree_with_refuter',
  'dismiss_critique',
  'turn_into_hard_constraint',
] as const;
export type DebateRefereeAction = (typeof DEBATE_REFEREE_ACTIONS)[number];

export const StartDebateRequest = Type.Object(
  {
    specId: Type.String({ minLength: 1 }),
    authorFamily: ModelFamilyRefSchema,
    personaSkin: Type.Optional(Type.Object({ id: Type.String({ minLength: 1 }) }, objectOptions)),
  },
  objectOptions,
);
export type StartDebateRequest = Static<typeof StartDebateRequest>;

export const DebateTurnSchema = Type.Object(
  {
    round: Type.Integer({ minimum: 1, maximum: DEBATE_MAX_ROUNDS_VALUE }),
    side: literals(['author', 'refuter'] as const),
    text: Type.String(),
    truncated: Type.Boolean(),
    critiqueId: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
  },
  objectOptions,
);

export const DebateCritiqueSchema = Type.Object(
  {
    id: Type.String({ minLength: 1 }),
    text: Type.String(),
    status: literals(['open', 'agreed', 'dismissed', 'hard_constraint'] as const),
    reason: Type.Union([Type.String(), Type.Null()]),
  },
  objectOptions,
);

export const DebateResponse = Type.Object(
  {
    id: UuidSchema,
    specId: Type.String({ minLength: 1 }),
    version: Type.Integer({ minimum: 1 }),
    authorFamily: ModelFamilyRefSchema,
    criticFamily: ModelFamilyRefSchema,
    banners: Type.Array(Type.String()),
    round: Type.Integer({ minimum: 0, maximum: DEBATE_MAX_ROUNDS_VALUE }),
    status: literals(['open', 'max_rounds'] as const),
    turns: Type.Array(DebateTurnSchema),
    critiques: Type.Array(DebateCritiqueSchema),
    suppressedCritiques: Type.Integer({ minimum: 0 }),
  },
  objectOptions,
);
export type DebateResponse = Static<typeof DebateResponse>;

export const RefereeDebateRequest = Type.Object(
  {
    critiqueId: Type.String({ minLength: 1 }),
    action: literals(DEBATE_REFEREE_ACTIONS),
    reason: Type.Optional(Type.String({ minLength: 1 })),
  },
  objectOptions,
);
export type RefereeDebateRequest = Static<typeof RefereeDebateRequest>;

export const COCKPIT_ROUTES = [
  {
    method: 'GET',
    path: '/cockpit/sessions/{id}',
    params: Type.Object({ id: Type.String({ minLength: 1 }) }, objectOptions),
    query: CockpitSessionQuery,
    response: CockpitSessionResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/cockpit/verdict',
    body: CockpitVerdictRequest,
    response: CockpitVerdictResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/debate/start',
    body: StartDebateRequest,
    response: DebateResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/debate/{id}',
    params: IdParams,
    response: DebateResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/debate/{id}/referee',
    params: IdParams,
    body: RefereeDebateRequest,
    response: DebateResponse,
    errors: ProblemDetailsSchema,
  },
] as const satisfies readonly ApiRoute[];

export const HoverExplainRequest = Type.Object(
  {
    repoSlug: Type.String({ minLength: 1 }),
    filePath: RelativePathSchema,
    blobSha: Type.String({ minLength: 1 }),
    astNodeRange: Type.Object(
      {
        startByte: Type.Integer({ minimum: 0 }),
        endByte: Type.Integer({ minimum: 0 }),
      },
      objectOptions,
    ),
  },
  objectOptions,
);
export type HoverExplainRequest = Static<typeof HoverExplainRequest>;

export const HOVER_QUESTION_MAX_LENGTH = 1000;

export const HoverFollowUpRequest = Type.Object(
  {
    cardId: Type.String({ minLength: 1 }),
    question: Type.String({ minLength: 1, maxLength: HOVER_QUESTION_MAX_LENGTH }),
  },
  objectOptions,
);
export type HoverFollowUpRequest = Static<typeof HoverFollowUpRequest>;

export const HoverFollowUpResponse = Type.Object(
  {
    cardId: Type.String({ minLength: 1 }),
    answer: Type.String(),
    local: Type.Boolean(),
    modelFamily: Type.String({ minLength: 1 }),
  },
  objectOptions,
);
export type HoverFollowUpResponse = Static<typeof HoverFollowUpResponse>;

export const LockHoverPreferenceRequest = Type.Object(
  {
    cardId: Type.String({ minLength: 1 }),
    baseRev: Type.Integer({ minimum: 0 }),
    payloadHash: Sha256RefSchema,
    statement: Type.Optional(Type.String({ minLength: 1 })),
  },
  objectOptions,
);
export type LockHoverPreferenceRequest = Static<typeof LockHoverPreferenceRequest>;

export const LockHoverPreferenceResponse = Type.Object(
  {
    proposalId: UuidSchema,
    status: Type.Literal('staged'),
    sensorCandidateStaged: Type.Boolean(),
  },
  objectOptions,
);
export type LockHoverPreferenceResponse = Static<typeof LockHoverPreferenceResponse>;

export const HOVER_ROUTES = [
  {
    method: 'POST',
    path: '/code/hover-explain',
    body: HoverExplainRequest,
    response: HoverCodeExplainerPayloadSchema,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/code/hover-explain/follow-up',
    body: HoverFollowUpRequest,
    response: HoverFollowUpResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/code/hover-explain/lock-preference',
    body: LockHoverPreferenceRequest,
    response: LockHoverPreferenceResponse,
    errors: ProblemDetailsSchema,
  },
] as const satisfies readonly ApiRoute[];
