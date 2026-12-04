// SPDX-License-Identifier: Apache-2.0
// Work items, intake, orchestration plans and runs API DTOs.

import { Type, type Static } from '@sinclair/typebox';

import {
  CursorPage,
  ClassificationSchema,
  IdSchema,
  IntakeDepthSchema,
  Iso8601Schema,
  NamespacedKeySchema,
  PageQuerySchema,
  ProblemDetailsSchema,
  RepoNameSchema,
  RunnerKindSchema,
  Sha256RefSchema,
  UuidSchema,
  WorkOriginSchema,
} from '../common';
import { IntakeDossier } from '../messages/intake-dossier';
import { OrchestrationPlan } from '../messages/orchestration-plan';
import { WORKFLOW_STEP_KINDS } from '../messages/workflow';
import { AgentEvent } from '../runtime/agent-events';
import { CanonicalTicketQuerySchema } from '../v2/ticket-provider-schemas';
import { TicketOperationStatus } from './tickets';
import type { ApiRoute } from './session';

const objectOptions = { additionalProperties: false as const };

export const WORK_ITEM_STATUSES = [
  'inbox',
  'ready',
  'intake',
  'planned',
  'running',
  'in_review',
  'done',
  'abandoned',
  'followed_up',
] as const;
export type WorkItemStatus = (typeof WORK_ITEM_STATUSES)[number];
const WorkItemStatusSchema = Type.Union(WORK_ITEM_STATUSES.map((value) => Type.Literal(value)));

export const INTAKE_SUBSTATES = [
  'gathering',
  'waiting_for_me',
  'waiting_for_others',
  'confirmed',
] as const;
export type IntakeSubstate = (typeof INTAKE_SUBSTATES)[number];
const IntakeSubstateSchema = Type.Union(INTAKE_SUBSTATES.map((value) => Type.Literal(value)));

export const IMPORTED_VIA = ['key', 'url', 'query', 'parent'] as const;
export type ImportedVia = (typeof IMPORTED_VIA)[number];
const ImportedViaSchema = Type.Union(IMPORTED_VIA.map((value) => Type.Literal(value)));

const StartIntakeDepthSchema = IntakeDepthSchema;

const INTAKE_QUESTION_AUDIENCES = ['me', 'reporter', 'owner', 'other'] as const;
const IntakeQuestionAudienceSchema = Type.Union(
  INTAKE_QUESTION_AUDIENCES.map((value) => Type.Literal(value)),
);

const INTAKE_QUESTION_CHANNELS = ['console', 'ticket_comment', 'slack_outbox'] as const;
const IntakeQuestionChannelSchema = Type.Union(
  INTAKE_QUESTION_CHANNELS.map((value) => Type.Literal(value)),
);

const INTAKE_QUESTION_STATUSES = ['open', 'sent', 'answered', 'assumed', 'withdrawn'] as const;
const IntakeQuestionStatusSchema = Type.Union(
  INTAKE_QUESTION_STATUSES.map((value) => Type.Literal(value)),
);

const INTAKE_TOOL_CAPABILITIES = ['read', 'write', 'unknown'] as const;
const IntakeToolCapabilitySchema = Type.Union(
  INTAKE_TOOL_CAPABILITIES.map((value) => Type.Literal(value)),
);

const INTAKE_TOOL_STATUSES = ['suggested', 'approved', 'denied'] as const;
const IntakeToolStatusSchema = Type.Union(INTAKE_TOOL_STATUSES.map((value) => Type.Literal(value)));

const PLAN_STATUSES = ['proposed', 'approved', 'rejected', 'stale', 'superseded'] as const;
const PlanStatusSchema = Type.Union(PLAN_STATUSES.map((value) => Type.Literal(value)));

const AGENT_REQUEST_MODES = ['require', 'exclude', 'prefer'] as const;
const AgentRequestModeSchema = Type.Union(AGENT_REQUEST_MODES.map((value) => Type.Literal(value)));

const AGENT_REQUEST_SCOPES = ['work_item', 'profile'] as const;
const AgentRequestScopeSchema = Type.Union(
  AGENT_REQUEST_SCOPES.map((value) => Type.Literal(value)),
);

const RUN_STATUSES = [
  'queued',
  'running',
  'waiting_gate',
  'succeeded',
  'failed',
  'cancelled',
] as const;
const RunStatusSchema = Type.Union(RUN_STATUSES.map((value) => Type.Literal(value)));

const RUN_STEP_STATUSES = [
  'queued',
  'running',
  'waiting_gate',
  'succeeded',
  'failed',
  'cancelled',
  'skipped',
] as const;
const RunStepStatusSchema = Type.Union(RUN_STEP_STATUSES.map((value) => Type.Literal(value)));

const GATE_STATUSES = ['pending', 'approved', 'rejected', 'stale'] as const;
const GateStatusSchema = Type.Union(GATE_STATUSES.map((value) => Type.Literal(value)));

const GATE_DECISIONS = ['approved', 'rejected'] as const;
const GateDecisionSchema = Type.Union(GATE_DECISIONS.map((value) => Type.Literal(value)));

const RUN_NOTE_KINDS = ['finding', 'knowledge_gap', 'question', 'instruction', 'decision'] as const;
const RunNoteKindSchema = Type.Union(RUN_NOTE_KINDS.map((value) => Type.Literal(value)));

export const CreateWorkItemRequest = Type.Object(
  {
    title: Type.String({ minLength: 1 }),
    description: Type.Optional(Type.String()),
    ticketKey: Type.Optional(Type.String({ minLength: 1 })),
  },
  objectOptions,
);
export type CreateWorkItemRequest = Static<typeof CreateWorkItemRequest>;

export const ListWorkItemsQuery = PageQuerySchema;
export type ListWorkItemsQuery = Static<typeof ListWorkItemsQuery>;

/** Optional readiness, workflow and active-run pointers on list rows are produced by server work routes when present. */
export const WorkItemReadinessResponse = Type.Object(
  {
    definitionOfReady: Type.Union([Type.Literal('passes'), Type.Literal('fails')]),
    missing: Type.Array(Type.String()),
    blocking: Type.Array(Type.String()),
  },
  objectOptions,
);
export type WorkItemReadinessResponse = Static<typeof WorkItemReadinessResponse>;

export const WorkItemAssignedWorkflow = Type.Object(
  {
    source: Type.Union([Type.Literal('flavour_default'), Type.Literal('intake_recommendation')]),
    key: NamespacedKeySchema,
  },
  objectOptions,
);
export type WorkItemAssignedWorkflow = Static<typeof WorkItemAssignedWorkflow>;

export const WorkItemResponse = Type.Object(
  {
    id: UuidSchema,
    title: Type.String({ minLength: 1 }),
    origin: WorkOriginSchema,
    importedVia: Type.Union([ImportedViaSchema, Type.Null()]),
    status: WorkItemStatusSchema,
    intakeSubstate: Type.Optional(IntakeSubstateSchema),
    ticketKey: Type.Optional(Type.String({ minLength: 1 })),
    readiness: Type.Optional(WorkItemReadinessResponse),
    repo: Type.Optional(RepoNameSchema),
    priority: Type.Optional(Type.String({ minLength: 1 })),
    flavourKey: Type.Optional(NamespacedKeySchema),
    assignedWorkflow: Type.Optional(WorkItemAssignedWorkflow),
    activeIntakeRunId: Type.Optional(UuidSchema),
    activePlanId: Type.Optional(UuidSchema),
    activeRunId: Type.Optional(UuidSchema),
    createdAt: Iso8601Schema,
    updatedAt: Iso8601Schema,
  },
  objectOptions,
);
export type WorkItemResponse = Static<typeof WorkItemResponse>;

export const ImportWorkItemRow = Type.Object(
  {
    item: WorkItemResponse,
    disposition: Type.Union([Type.Literal('created'), Type.Literal('existing')]),
    readiness: WorkItemReadinessResponse,
  },
  objectOptions,
);
export type ImportWorkItemRow = Static<typeof ImportWorkItemRow>;

export const WorkItemListResponse = CursorPage(WorkItemResponse);
export type WorkItemListResponse = Static<typeof WorkItemListResponse>;

export const WorkItemParams = Type.Object({ id: UuidSchema }, objectOptions);
export type WorkItemParams = Static<typeof WorkItemParams>;

export const ImportWorkItemsRequest = Type.Union([
  Type.Object(
    { keys: Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }) },
    objectOptions,
  ),
  Type.Object(
    { urls: Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }) },
    objectOptions,
  ),
  Type.Object({ query: CanonicalTicketQuerySchema }, objectOptions),
  Type.Object({ parent: Type.String({ minLength: 1 }) }, objectOptions),
]);
export type ImportWorkItemsRequest = Static<typeof ImportWorkItemsRequest>;

export const ImportWorkItemsResponse = Type.Object(
  {
    items: Type.Array(ImportWorkItemRow),
  },
  objectOptions,
);
export type ImportWorkItemsResponse = Static<typeof ImportWorkItemsResponse>;

export const StartIntakeRequest = Type.Object(
  {
    depth: Type.Optional(StartIntakeDepthSchema),
    reason: Type.Optional(Type.String({ minLength: 1 })),
  },
  objectOptions,
);
export type StartIntakeRequest = Static<typeof StartIntakeRequest>;

export const IntakeParams = Type.Object({ id: UuidSchema }, objectOptions);
export type IntakeParams = Static<typeof IntakeParams>;

export const IntakeQuestionParams = Type.Object(
  {
    id: UuidSchema,
    questionId: UuidSchema,
  },
  objectOptions,
);
export type IntakeQuestionParams = Static<typeof IntakeQuestionParams>;

export const IntakeQuestion = Type.Object(
  {
    id: UuidSchema,
    text: Type.String({ minLength: 1 }),
    why: Type.String({ minLength: 1 }),
    checkedRefs: Type.Array(Type.String()),
    options: Type.Array(Type.String()),
    assumption: Type.Optional(Type.String()),
    blocking: Type.Boolean(),
    audience: IntakeQuestionAudienceSchema,
    channel: IntakeQuestionChannelSchema,
    status: IntakeQuestionStatusSchema,
  },
  objectOptions,
);
export type IntakeQuestion = Static<typeof IntakeQuestion>;

const INTAKE_SOURCE_STATUSES = ['read', 'skipped', 'failed'] as const;
const IntakeSourceStatusSchema = Type.Union(
  INTAKE_SOURCE_STATUSES.map((value) => Type.Literal(value)),
);

const IntakeSourceSchema = Type.Object(
  {
    kind: Type.String({ minLength: 1 }),
    ref: Type.String({ minLength: 1 }),
    tool: Type.Optional(Type.String()),
    query: Type.Optional(Type.String()),
    resultHash: Type.Optional(Sha256RefSchema),
    classification: Type.Optional(ClassificationSchema),
    status: IntakeSourceStatusSchema,
    fetchedAt: Iso8601Schema,
  },
  objectOptions,
);

export const IntakeRunResponse = Type.Object(
  {
    id: UuidSchema,
    workItemId: UuidSchema,
    depth: IntakeDepthSchema,
    depthReasons: Type.Array(Type.String()),
    budget: Type.Object(
      {
        minutes: Type.Integer({ minimum: 0 }),
        researchers: Type.Integer({ minimum: 0 }),
      },
      objectOptions,
    ),
    spent: Type.Object(
      {
        minutes: Type.Integer({ minimum: 0 }),
        researchers: Type.Integer({ minimum: 0 }),
      },
      objectOptions,
    ),
    dossier: Type.Union([IntakeDossier, Type.Null()]),
    dossierHash: Type.Union([Sha256RefSchema, Type.Null()]),
    stale: Type.Boolean(),
    questions: Type.Array(IntakeQuestion),
    sources: Type.Array(IntakeSourceSchema),
  },
  objectOptions,
);
export type IntakeRunResponse = Static<typeof IntakeRunResponse>;

const IntakeAnswerEntrySchema = Type.Union([
  Type.Object({ questionId: UuidSchema, answer: Type.String({ minLength: 1 }) }, objectOptions),
  Type.Object({ questionId: UuidSchema, dontKnow: Type.Literal(true) }, objectOptions),
  Type.Object({ questionId: UuidSchema, acceptAssumption: Type.Literal(true) }, objectOptions),
]);

export const AnswerIntakeQuestionsRequest = Type.Object(
  {
    answers: Type.Array(IntakeAnswerEntrySchema, { minItems: 1 }),
  },
  objectOptions,
);
export type AnswerIntakeQuestionsRequest = Static<typeof AnswerIntakeQuestionsRequest>;

export const AddIntakeSourceRequest = Type.Object(
  {
    kind: Type.Union([Type.Literal('link'), Type.Literal('note'), Type.Literal('slack_thread')]),
    ref: Type.String({ minLength: 1 }),
    title: Type.Optional(Type.String({ minLength: 1 })),
  },
  objectOptions,
);
export type AddIntakeSourceRequest = Static<typeof AddIntakeSourceRequest>;

export const ChangeIntakeDepthRequest = Type.Object(
  {
    depth: IntakeDepthSchema,
    reason: Type.Optional(Type.String({ minLength: 1 })),
  },
  objectOptions,
);
export type ChangeIntakeDepthRequest = Static<typeof ChangeIntakeDepthRequest>;

export const ConfirmIntakeRequest = Type.Object(
  {
    specHash: Sha256RefSchema,
    dossierHash: Sha256RefSchema,
    approvalId: Type.Optional(UuidSchema),
  },
  objectOptions,
);
export type ConfirmIntakeRequest = Static<typeof ConfirmIntakeRequest>;

export const SendIntakeQuestionRequest = Type.Object(
  {
    approvalId: Type.Optional(UuidSchema),
  },
  objectOptions,
);
export type SendIntakeQuestionRequest = Static<typeof SendIntakeQuestionRequest>;

export const IntakeQuestionSendResponse = Type.Object(
  {
    questionId: UuidSchema,
    operation: TicketOperationStatus,
  },
  objectOptions,
);
export type IntakeQuestionSendResponse = Static<typeof IntakeQuestionSendResponse>;

export const IntakeToolResponse = Type.Object(
  {
    id: UuidSchema,
    server: Type.String({ minLength: 1 }),
    tool: Type.String({ minLength: 1 }),
    capability: IntakeToolCapabilitySchema,
    profile: Type.String({ minLength: 1 }),
    status: IntakeToolStatusSchema,
    decidedAt: Type.Union([Iso8601Schema, Type.Null()]),
    lastSeenAt: Iso8601Schema,
  },
  objectOptions,
);
export type IntakeToolResponse = Static<typeof IntakeToolResponse>;

export const IntakeToolListResponse = Type.Object(
  {
    items: Type.Array(IntakeToolResponse),
  },
  objectOptions,
);
export type IntakeToolListResponse = Static<typeof IntakeToolListResponse>;

export const DiscoverIntakeToolsResponse = Type.Object(
  {
    suggestions: Type.Array(IntakeToolResponse),
  },
  objectOptions,
);
export type DiscoverIntakeToolsResponse = Static<typeof DiscoverIntakeToolsResponse>;

export const IntakeToolParams = Type.Object({ id: UuidSchema }, objectOptions);
export type IntakeToolParams = Static<typeof IntakeToolParams>;

export const DecideIntakeToolRequest = Type.Object(
  {
    decision: Type.Union([Type.Literal('approved'), Type.Literal('denied')]),
  },
  objectOptions,
);
export type DecideIntakeToolRequest = Static<typeof DecideIntakeToolRequest>;

export const CreatePlanRequest = Type.Object({}, objectOptions);
export type CreatePlanRequest = Static<typeof CreatePlanRequest>;

export const PlanParams = Type.Object({ id: UuidSchema }, objectOptions);
export type PlanParams = Static<typeof PlanParams>;

export const PlanResponse = Type.Object(
  {
    id: UuidSchema,
    plan: OrchestrationPlan,
    planHash: Sha256RefSchema,
    dossierHash: Sha256RefSchema,
    intakeRunId: UuidSchema,
    stale: Type.Boolean(),
    status: PlanStatusSchema,
  },
  objectOptions,
);
export type PlanResponse = Static<typeof PlanResponse>;

export const AmendPlanRequest = Type.Object(
  {
    plan: OrchestrationPlan,
    reason: Type.String({ minLength: 1 }),
  },
  objectOptions,
);
export type AmendPlanRequest = Static<typeof AmendPlanRequest>;

export const AmendPlanResponse = Type.Object(
  {
    plan: PlanResponse,
    diff: Type.String({ minLength: 1 }),
  },
  objectOptions,
);
export type AmendPlanResponse = Static<typeof AmendPlanResponse>;

export const ApprovePlanRequest = Type.Object(
  {
    planHash: Sha256RefSchema,
    approvalId: Type.Optional(UuidSchema),
  },
  objectOptions,
);
export type ApprovePlanRequest = Static<typeof ApprovePlanRequest>;

export const CreateAgentRequestRequest = Type.Object(
  {
    agentKey: NamespacedKeySchema,
    mode: AgentRequestModeSchema,
    scope: AgentRequestScopeSchema,
    reason: Type.Optional(Type.String({ minLength: 1 })),
  },
  objectOptions,
);
export type CreateAgentRequestRequest = Static<typeof CreateAgentRequestRequest>;

export const AgentRequestResponse = Type.Object(
  {
    id: UuidSchema,
    agentKey: NamespacedKeySchema,
    mode: AgentRequestModeSchema,
    scope: AgentRequestScopeSchema,
    reason: Type.Optional(Type.String()),
    waivedInPlan: Type.Boolean(),
  },
  objectOptions,
);
export type AgentRequestResponse = Static<typeof AgentRequestResponse>;

export const StartRunRequest = Type.Object(
  {
    workItemId: UuidSchema,
    workflowKey: NamespacedKeySchema,
    planId: UuidSchema,
    use: Type.Optional(Type.Array(NamespacedKeySchema)),
    exclude: Type.Optional(Type.Array(NamespacedKeySchema)),
  },
  objectOptions,
);
export type StartRunRequest = Static<typeof StartRunRequest>;

export const ListRunsQuery = PageQuerySchema;
export type ListRunsQuery = Static<typeof ListRunsQuery>;

const RunStepAgentSchema = Type.Object(
  {
    id: IdSchema,
    role: Type.String({ minLength: 1 }),
    kind: Type.Literal('agent'),
    blueprintKey: NamespacedKeySchema,
    blueprintVersion: Type.String({ minLength: 1 }),
    blueprintHash: Sha256RefSchema,
    status: RunStepStatusSchema,
  },
  objectOptions,
);

const RunStepNonAgentKindSchema = Type.Union(
  WORKFLOW_STEP_KINDS.filter((value) => value !== 'agent').map((value) => Type.Literal(value)),
);

const RunStepNonAgentSchema = Type.Object(
  {
    id: IdSchema,
    role: Type.String({ minLength: 1 }),
    kind: RunStepNonAgentKindSchema,
    status: RunStepStatusSchema,
  },
  objectOptions,
);

const RunStepSchema = Type.Union([RunStepAgentSchema, RunStepNonAgentSchema]);

const RunGateSchema = Type.Object(
  {
    id: IdSchema,
    status: GateStatusSchema,
    label: Type.String({ minLength: 1 }),
  },
  objectOptions,
);

export const RunResponse = Type.Object(
  {
    id: UuidSchema,
    workItemId: UuidSchema,
    planId: UuidSchema,
    workflowKey: NamespacedKeySchema,
    status: RunStatusSchema,
    runner: RunnerKindSchema,
    repo: Type.Optional(RepoNameSchema),
    startedAt: Type.Union([Iso8601Schema, Type.Null()]),
    completedAt: Type.Union([Iso8601Schema, Type.Null()]),
    steps: Type.Array(RunStepSchema),
    gates: Type.Array(RunGateSchema),
  },
  objectOptions,
);
export type RunResponse = Static<typeof RunResponse>;

export const RunListResponse = CursorPage(RunResponse);
export type RunListResponse = Static<typeof RunListResponse>;

export const RunParams = Type.Object({ id: UuidSchema }, objectOptions);
export type RunParams = Static<typeof RunParams>;

export const RunGateParams = Type.Object(
  {
    id: UuidSchema,
    gateId: IdSchema,
  },
  objectOptions,
);
export type RunGateParams = Static<typeof RunGateParams>;

export const DecideGateRequest = Type.Object(
  {
    decision: GateDecisionSchema,
    comment: Type.Optional(Type.String()),
  },
  objectOptions,
);
export type DecideGateRequest = Static<typeof DecideGateRequest>;

export const AddRunNoteRequest = Type.Object(
  {
    body: Type.String({ minLength: 1 }),
    stepId: Type.Optional(IdSchema),
    anchor: Type.Optional(
      Type.Object(
        {
          path: Type.String({ minLength: 1 }),
          line: Type.Integer({ minimum: 1 }),
        },
        objectOptions,
      ),
    ),
    kind: RunNoteKindSchema,
  },
  objectOptions,
);
export type AddRunNoteRequest = Static<typeof AddRunNoteRequest>;

export const CancelRunRequest = Type.Object(
  {
    reason: Type.String({ minLength: 1 }),
  },
  objectOptions,
);
export type CancelRunRequest = Static<typeof CancelRunRequest>;

export const WORK_ROUTES = [
  {
    method: 'POST',
    path: '/work-items',
    body: CreateWorkItemRequest,
    response: WorkItemResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/work-items',
    query: ListWorkItemsQuery,
    response: WorkItemListResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/work-items/{id}',
    params: WorkItemParams,
    response: WorkItemResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/work-items/import',
    body: ImportWorkItemsRequest,
    response: ImportWorkItemsResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/work-items/{id}/intake',
    params: WorkItemParams,
    body: StartIntakeRequest,
    response: IntakeRunResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/intake/{id}',
    params: IntakeParams,
    response: IntakeRunResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/intake/{id}/events',
    params: IntakeParams,
    response: AgentEvent,
    sse: true,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/intake/{id}/answers',
    params: IntakeParams,
    body: AnswerIntakeQuestionsRequest,
    response: IntakeRunResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/intake/{id}/questions/{questionId}/send',
    params: IntakeQuestionParams,
    body: SendIntakeQuestionRequest,
    response: IntakeQuestionSendResponse,
    approvalAction: 'ticket.comment.create',
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/intake/{id}/sources',
    params: IntakeParams,
    body: AddIntakeSourceRequest,
    response: IntakeRunResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/intake/{id}/depth',
    params: IntakeParams,
    body: ChangeIntakeDepthRequest,
    response: IntakeRunResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/intake/{id}/confirm',
    params: IntakeParams,
    body: ConfirmIntakeRequest,
    response: IntakeRunResponse,
    approvalAction: 'intake.confirm',
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/intake-tools',
    response: IntakeToolListResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/intake-tools/discover',
    response: DiscoverIntakeToolsResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/intake-tools/{id}/decision',
    params: IntakeToolParams,
    body: DecideIntakeToolRequest,
    response: IntakeToolResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/work-items/{id}/plans',
    params: WorkItemParams,
    body: CreatePlanRequest,
    response: PlanResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/plans/{id}',
    params: PlanParams,
    response: PlanResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'PATCH',
    path: '/plans/{id}',
    params: PlanParams,
    body: AmendPlanRequest,
    response: AmendPlanResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/plans/{id}/approve',
    params: PlanParams,
    body: ApprovePlanRequest,
    response: PlanResponse,
    approvalAction: 'plan.approve',
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/work-items/{id}/agent-requests',
    params: WorkItemParams,
    body: CreateAgentRequestRequest,
    response: AgentRequestResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/runs',
    body: StartRunRequest,
    response: RunResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/runs',
    query: ListRunsQuery,
    response: RunListResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/runs/{id}',
    params: RunParams,
    response: RunResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/runs/{id}/events',
    params: RunParams,
    response: AgentEvent,
    sse: true,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/runs/{id}/gates/{gateId}/decision',
    params: RunGateParams,
    body: DecideGateRequest,
    response: RunResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/runs/{id}/notes',
    params: RunParams,
    body: AddRunNoteRequest,
    response: RunResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/runs/{id}/cancel',
    params: RunParams,
    body: CancelRunRequest,
    response: RunResponse,
    errors: ProblemDetailsSchema,
  },
] as const satisfies readonly ApiRoute[];
