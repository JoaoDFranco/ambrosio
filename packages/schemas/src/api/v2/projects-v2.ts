// SPDX-License-Identifier: Apache-2.0
// Project, federation, admission and transfer-book route tables.

import { Type, type Static, type TLiteral, type TUnion } from '@sinclair/typebox';

import {
  CursorPage,
  Iso8601Schema,
  PageQuerySchema,
  ProblemDetailsSchema,
  Sha256RefSchema,
  UnitRefSchema,
  UuidSchema,
} from '../../common';
import {
  MOUNT_ACCESS_MODES,
  MountAccessModeSchema,
  TeamRoutingModeSchema,
} from '../../v2/brain-binding-schemas';
import {
  ADMISSION_STAGE0_VERDICTS,
  BindingRoleSchema,
  BrainScopeSchema,
  RoutedProjectBrainBindingSchema,
  RoutedProjectBrainEnvelopeSchema,
  RoutingScopeFilterSchema,
  TransferModeSchema,
} from '../../v2/multi-team-routing-schemas';
import {
  ContextResumePacketSchema,
  ParaKindSchema,
  ParaProjectSchema,
  ProjectSlugSchema,
  ProjectTemplateSchema,
} from '../../v2/project-schemas';
import { TicketProviderIdSchema } from '../../v2/ticket-provider-schemas';
import type { ApiRoute } from '../session';
import { ProjectSlugParams } from './knowledge-v2';

const objectOptions = { additionalProperties: false as const };

type LiteralUnion<T extends readonly string[]> = TUnion<TLiteral<T[number]>[]>;

function literals<const T extends readonly string[]>(values: T): LiteralUnion<T> {
  return Type.Union(values.map((value) => Type.Literal(value)));
}

const IdParams = Type.Object({ id: UuidSchema }, objectOptions);
const EmptyBody = Type.Object({}, objectOptions);

// Projects

export const ProjectRepoBindingSchema = Type.Object(
  { repoSlug: Type.String({ minLength: 1 }), path: Type.String({ minLength: 1 }) },
  objectOptions,
);
export type ProjectRepoBinding = Static<typeof ProjectRepoBindingSchema>;

export const ListProjectsQuery = Type.Composite(
  [
    PageQuerySchema,
    Type.Object(
      {
        paraKind: Type.Optional(ParaKindSchema),
        template: Type.Optional(ProjectTemplateSchema),
      },
      objectOptions,
    ),
  ],
  objectOptions,
);
export type ListProjectsQuery = Static<typeof ListProjectsQuery>;

export const ProjectListResponse = CursorPage(ParaProjectSchema);
export type ProjectListResponse = Static<typeof ProjectListResponse>;

/** Repositories are bound by the real path the service resolves; the client sends the path only. */
export const CreateProjectRequest = Type.Object(
  {
    slug: ProjectSlugSchema,
    title: Type.String({ minLength: 1 }),
    template: ProjectTemplateSchema,
    ticketProvider: Type.Optional(TicketProviderIdSchema),
    repos: Type.Optional(Type.Array(ProjectRepoBindingSchema)),
  },
  objectOptions,
);
export type CreateProjectRequest = Static<typeof CreateProjectRequest>;

export const UpdateProjectRequest = Type.Object(
  {
    title: Type.Optional(Type.String({ minLength: 1 })),
    ticketProvider: Type.Optional(TicketProviderIdSchema),
    repos: Type.Optional(Type.Array(ProjectRepoBindingSchema)),
  },
  { ...objectOptions, minProperties: 1 },
);
export type UpdateProjectRequest = Static<typeof UpdateProjectRequest>;

export const ArchiveProjectRequest = EmptyBody;
export type ArchiveProjectRequest = Static<typeof ArchiveProjectRequest>;

export const WriteHandoffRequest = Type.Object(
  {
    breadcrumbNote: Type.Optional(Type.String({ maxLength: 200, pattern: '^[^\\n\\r]*$' })),
  },
  objectOptions,
);
export type WriteHandoffRequest = Static<typeof WriteHandoffRequest>;

export const HUB_ARTIFACT_STATES = ['present', 'missing', 'stale'] as const;

export const HubArtifactRowSchema = Type.Object(
  {
    artifact: Type.String({ minLength: 1 }),
    state: literals(HUB_ARTIFACT_STATES),
    ref: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
  },
  objectOptions,
);

export const HubChangelogEntrySchema = Type.Object(
  { at: Iso8601Schema, text: Type.String({ minLength: 1 }), ref: Type.String({ minLength: 1 }) },
  objectOptions,
);

/** Recommendations are per repository; no field of the hub names or ranks a person. */
export const HubPackageRecommendationSchema = Type.Object(
  {
    repoSlug: Type.String({ minLength: 1 }),
    packageKey: Type.String({ minLength: 1 }),
    reason: Type.String({ minLength: 1 }),
  },
  objectOptions,
);

export const FeatureHubResponse = Type.Object(
  {
    projectId: Type.String({ minLength: 1 }),
    artifactMatrix: Type.Array(HubArtifactRowSchema),
    changelog: Type.Array(HubChangelogEntrySchema),
    summary: Type.Object(
      {
        text: Type.String(),
        wordCount: Type.Integer({ minimum: 0, maximum: 180 }),
        citations: Type.Array(UnitRefSchema),
      },
      objectOptions,
    ),
    packageRecommendations: Type.Array(HubPackageRecommendationSchema),
  },
  objectOptions,
);
export type FeatureHubResponse = Static<typeof FeatureHubResponse>;

export const FocusResponse = Type.Object(
  {
    projectSlug: Type.Union([ProjectSlugSchema, Type.Null()]),
    openRuns: Type.Integer({ minimum: 0 }),
    wipWarning: Type.Boolean(),
  },
  objectOptions,
);
export type FocusResponse = Static<typeof FocusResponse>;

export const SetFocusRequest = Type.Object(
  { projectSlug: Type.Union([ProjectSlugSchema, Type.Null()]) },
  objectOptions,
);
export type SetFocusRequest = Static<typeof SetFocusRequest>;

export const STUDY_TASK_KIND_VALUES = ['chapter', 'lab', 'question', 'misconception'] as const;
export const STUDY_TASK_STATUS_VALUES = ['open', 'in_progress', 'done', 'archived'] as const;

export const StudyTaskSchema = Type.Object(
  {
    id: Type.String({ minLength: 1 }),
    projectId: Type.String({ minLength: 1 }),
    kind: literals(STUDY_TASK_KIND_VALUES),
    title: Type.String({ minLength: 1 }),
    bodyMd: Type.String(),
    status: literals(STUDY_TASK_STATUS_VALUES),
    position: Type.Integer({ minimum: 0 }),
  },
  objectOptions,
);
export type StudyTaskView = Static<typeof StudyTaskSchema>;

export const StudyTaskListResponse = CursorPage(StudyTaskSchema);
export type StudyTaskListResponse = Static<typeof StudyTaskListResponse>;

export const ListStudyTasksQuery = Type.Composite(
  [
    PageQuerySchema,
    Type.Object({ status: Type.Optional(literals(STUDY_TASK_STATUS_VALUES)) }, objectOptions),
  ],
  objectOptions,
);
export type ListStudyTasksQuery = Static<typeof ListStudyTasksQuery>;

export const CreateStudyTaskRequest = Type.Object(
  {
    kind: literals(STUDY_TASK_KIND_VALUES),
    title: Type.String({ minLength: 1 }),
    bodyMd: Type.String(),
  },
  objectOptions,
);
export type CreateStudyTaskRequest = Static<typeof CreateStudyTaskRequest>;

export const StudyCompileResponse = Type.Object(
  {
    submitted: Type.Integer({ minimum: 0 }),
    demotedToQuestion: Type.Integer({ minimum: 0 }),
  },
  objectOptions,
);
export type StudyCompileResponse = Static<typeof StudyCompileResponse>;

// Federation and bindings

export const BrainMountSchema = Type.Object(
  {
    id: UuidSchema,
    scope: BrainScopeSchema,
    url: Type.String({ minLength: 1 }),
    mode: MountAccessModeSchema,
    lastSyncAt: Type.Union([Iso8601Schema, Type.Null()]),
    mountedAt: Iso8601Schema,
  },
  objectOptions,
);
export type BrainMount = Static<typeof BrainMountSchema>;

export const BrainMountListResponse = CursorPage(BrainMountSchema);
export type BrainMountListResponse = Static<typeof BrainMountListResponse>;

/** The signing key is stored in the keychain by the service and is never part of a request or response. */
export const CreateBrainMountRequest = Type.Object(
  {
    scope: BrainScopeSchema,
    url: Type.String({ minLength: 1 }),
    mode: literals(MOUNT_ACCESS_MODES),
  },
  objectOptions,
);
export type CreateBrainMountRequest = Static<typeof CreateBrainMountRequest>;

export const BrainSyncResponse = Type.Union([
  Type.Object(
    {
      kind: Type.Literal('scheduled'),
      nextRunAt: Iso8601Schema,
      jitterSeconds: Type.Integer({ minimum: 0 }),
    },
    objectOptions,
  ),
  Type.Object(
    {
      kind: Type.Literal('pulled'),
      pulled: Type.Integer({ minimum: 0 }),
      skipped: Type.Integer({ minimum: 0 }),
      completedAt: Iso8601Schema,
    },
    objectOptions,
  ),
]);
export type BrainSyncResponse = Static<typeof BrainSyncResponse>;

export const TEAM_OUTBOX_STATUSES = ['pending', 'promoted', 'withdrawn', 'blocked'] as const;

export const TeamOutboxItemSchema = Type.Object(
  {
    id: UuidSchema,
    scope: BrainScopeSchema,
    unitKey: Type.String({ minLength: 1 }),
    status: literals(TEAM_OUTBOX_STATUSES),
    blockedStage: Type.Union([Type.Integer({ minimum: 0, maximum: 4 }), Type.Null()]),
    sourceScope: Type.Optional(BrainScopeSchema),
    payloadHash: Type.Optional(Sha256RefSchema),
    createdAt: Iso8601Schema,
  },
  objectOptions,
);
export type TeamOutboxItem = Static<typeof TeamOutboxItemSchema>;

export const ListOutboxQuery = Type.Composite(
  [
    PageQuerySchema,
    Type.Object({ status: Type.Optional(literals(TEAM_OUTBOX_STATUSES)) }, objectOptions),
  ],
  objectOptions,
);
export type ListOutboxQuery = Static<typeof ListOutboxQuery>;

export const TeamOutboxListResponse = CursorPage(TeamOutboxItemSchema);
export type TeamOutboxListResponse = Static<typeof TeamOutboxListResponse>;

export const PromotionBlockedItemSchema = Type.Object(
  {
    item: Type.String({ minLength: 1 }),
    stage: Type.Integer({ minimum: 0, maximum: 4 }),
    reason: Type.String({ minLength: 1 }),
  },
  objectOptions,
);
export type PromotionBlockedItem = Static<typeof PromotionBlockedItemSchema>;

export const PromoteBrainRequest = Type.Object(
  {
    scope: BrainScopeSchema,
    items: Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }),
    baseRev: Type.Integer({
      minimum: 0,
      description: 'Target brain revision the promotion is checked against for every item.',
    }),
    payloadHash: Sha256RefSchema,
    approvalId: Type.Optional(UuidSchema),
  },
  objectOptions,
);
export type PromoteBrainRequest = Static<typeof PromoteBrainRequest>;

export const PromoteBrainResponse = Type.Object(
  {
    promoted: Type.Array(Type.String({ minLength: 1 })),
    blocked: Type.Array(PromotionBlockedItemSchema),
  },
  objectOptions,
);
export type PromoteBrainResponse = Static<typeof PromoteBrainResponse>;

export const BrainBindingInputSchema = Type.Object(
  {
    brainId: BrainScopeSchema,
    bindingRole: BindingRoleSchema,
    scopeFilter: Type.Optional(RoutingScopeFilterSchema),
  },
  objectOptions,
);

/** The routing envelope is compiled by the service from the bindings; it is not accepted here. */
export const PutProjectBrainsRequest = Type.Object(
  {
    mode: TeamRoutingModeSchema,
    bindings: Type.Array(BrainBindingInputSchema),
  },
  objectOptions,
);
export type PutProjectBrainsRequest = Static<typeof PutProjectBrainsRequest>;

export const ProjectBrainsResponse = Type.Object(
  {
    projectSlug: ProjectSlugSchema,
    mode: TeamRoutingModeSchema,
    bindings: Type.Array(RoutedProjectBrainBindingSchema),
    envelope: RoutedProjectBrainEnvelopeSchema,
  },
  objectOptions,
);
export type ProjectBrainsResponse = Static<typeof ProjectBrainsResponse>;

// Admission and outbox

export const ADMISSION_HORIZONS = ['personal', 'team'] as const;

export const AdmissionDecisionSchema = Type.Object(
  {
    id: UuidSchema,
    horizon: literals(ADMISSION_HORIZONS),
    scope: BrainScopeSchema,
    candidateSha256: Sha256RefSchema,
    stage0Verdict: literals(ADMISSION_STAGE0_VERDICTS),
    contentCategory: Type.String({ minLength: 1 }),
    score: Type.Number({ minimum: 0, maximum: 1 }),
    admitted: Type.Boolean(),
    blockingStage: Type.Union([Type.Integer({ minimum: 0, maximum: 4 }), Type.Null()]),
    decidedAt: Iso8601Schema,
  },
  objectOptions,
);
export type AdmissionDecision = Static<typeof AdmissionDecisionSchema>;

export const ListAdmissionDecisionsQuery = Type.Composite(
  [
    PageQuerySchema,
    Type.Object(
      {
        horizon: Type.Optional(literals(ADMISSION_HORIZONS)),
        stage: Type.Optional(Type.Integer({ minimum: 0, maximum: 4 })),
      },
      objectOptions,
    ),
  ],
  objectOptions,
);
export type ListAdmissionDecisionsQuery = Static<typeof ListAdmissionDecisionsQuery>;

export const AdmissionDecisionListResponse = CursorPage(AdmissionDecisionSchema);
export type AdmissionDecisionListResponse = Static<typeof AdmissionDecisionListResponse>;

export const WithdrawOutboxItemRequest = EmptyBody;
export type WithdrawOutboxItemRequest = Static<typeof WithdrawOutboxItemRequest>;

// Transfer books

export const TransferTargetSchema = Type.Union([
  Type.Literal('personal'),
  Type.Object({ team: BrainScopeSchema }, objectOptions),
]);

export const CreateTransferBookRequest = Type.Object(
  {
    sourceBrain: BrainScopeSchema,
    target: TransferTargetSchema,
    topic: Type.String({ minLength: 1 }),
  },
  objectOptions,
);
export type CreateTransferBookRequest = Static<typeof CreateTransferBookRequest>;

export const TRANSFER_BOOK_STATUSES = ['compiled', 'verified', 'injected', 'failed'] as const;

export const TransferBookSchema = Type.Object(
  {
    id: UuidSchema,
    sourceBrain: BrainScopeSchema,
    targetBrain: BrainScopeSchema,
    mode: TransferModeSchema,
    topic: Type.String({ minLength: 1 }),
    bookSlug: Type.String({ minLength: 1 }),
    bookAstSha256: Sha256RefSchema,
    status: literals(TRANSFER_BOOK_STATUSES),
    citedUnitRevs: Type.Array(UnitRefSchema),
    createdAt: Iso8601Schema,
  },
  objectOptions,
);
export type TransferBook = Static<typeof TransferBookSchema>;

export const TRANSFER_VERIFY_FAILURES = [
  'uncited',
  'quote_hash_mismatch',
  'ceiling_exceeded',
] as const;

export const TransferVerifyResponse = Type.Object(
  {
    id: UuidSchema,
    bookAstSha256: Sha256RefSchema,
    verified: Type.Boolean(),
    paragraphCount: Type.Integer({ minimum: 0 }),
    failures: Type.Array(
      Type.Object(
        {
          paragraphId: Type.String({ minLength: 1 }),
          reason: literals(TRANSFER_VERIFY_FAILURES),
          citation: Type.Union([UnitRefSchema, Type.Null()]),
        },
        objectOptions,
      ),
    ),
  },
  objectOptions,
);
export type TransferVerifyResponse = Static<typeof TransferVerifyResponse>;

export const InjectTransferBookRequest = Type.Object(
  {
    bookAstSha256: Sha256RefSchema,
    baseRev: Type.Optional(Type.Integer({ minimum: 0 })),
    payloadHash: Type.Optional(Sha256RefSchema),
    approvalId: Type.Optional(UuidSchema),
  },
  objectOptions,
);
export type InjectTransferBookRequest = Static<typeof InjectTransferBookRequest>;

export const InjectTransferBookResponse = Type.Object(
  {
    id: UuidSchema,
    mode: TransferModeSchema,
    changesetId: Type.Union([UuidSchema, Type.Null()]),
    promoted: Type.Array(Type.String({ minLength: 1 })),
    blocked: Type.Array(PromotionBlockedItemSchema),
  },
  objectOptions,
);
export type InjectTransferBookResponse = Static<typeof InjectTransferBookResponse>;

export const PROJECTS_V2_ROUTES = [
  {
    method: 'GET',
    path: '/projects',
    query: ListProjectsQuery,
    response: ProjectListResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/projects',
    body: CreateProjectRequest,
    response: ParaProjectSchema,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/projects/{slug}',
    params: ProjectSlugParams,
    response: ParaProjectSchema,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'PATCH',
    path: '/projects/{slug}',
    params: ProjectSlugParams,
    body: UpdateProjectRequest,
    response: ParaProjectSchema,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/projects/{slug}/archive',
    params: ProjectSlugParams,
    body: ArchiveProjectRequest,
    response: ParaProjectSchema,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/projects/{slug}/handoff',
    params: ProjectSlugParams,
    body: WriteHandoffRequest,
    response: ContextResumePacketSchema,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/projects/{slug}/handoff',
    params: ProjectSlugParams,
    response: ContextResumePacketSchema,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/projects/{slug}/hub',
    params: ProjectSlugParams,
    response: FeatureHubResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/focus',
    response: FocusResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'PUT',
    path: '/focus',
    body: SetFocusRequest,
    response: FocusResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/projects/{slug}/study/tasks',
    params: ProjectSlugParams,
    query: ListStudyTasksQuery,
    response: StudyTaskListResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/projects/{slug}/study/tasks',
    params: ProjectSlugParams,
    body: CreateStudyTaskRequest,
    response: StudyTaskSchema,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/projects/{slug}/study/compile',
    params: ProjectSlugParams,
    body: EmptyBody,
    response: StudyCompileResponse,
    errors: ProblemDetailsSchema,
  },
] as const satisfies readonly ApiRoute[];

export const FEDERATION_ROUTES = [
  {
    method: 'GET',
    path: '/brain/mounts',
    query: PageQuerySchema,
    response: BrainMountListResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/brain/mounts',
    body: CreateBrainMountRequest,
    response: BrainMountSchema,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'DELETE',
    path: '/brain/mounts/{id}',
    params: IdParams,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/brain/mounts/{id}/sync',
    params: IdParams,
    body: EmptyBody,
    response: BrainSyncResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/brain/outbox',
    query: ListOutboxQuery,
    response: TeamOutboxListResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/brain/promote',
    body: PromoteBrainRequest,
    response: PromoteBrainResponse,
    approvalAction: 'brain.promote',
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/projects/{slug}/brains',
    params: ProjectSlugParams,
    response: ProjectBrainsResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'PUT',
    path: '/projects/{slug}/brains',
    params: ProjectSlugParams,
    body: PutProjectBrainsRequest,
    response: ProjectBrainsResponse,
    errors: ProblemDetailsSchema,
  },
] as const satisfies readonly ApiRoute[];

export const ADMISSION_ROUTES = [
  {
    method: 'GET',
    path: '/admission/decisions',
    query: ListAdmissionDecisionsQuery,
    response: AdmissionDecisionListResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/admission/decisions/{id}',
    params: IdParams,
    response: AdmissionDecisionSchema,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/team-outbox',
    query: ListOutboxQuery,
    response: TeamOutboxListResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/team-outbox/{id}/withdraw',
    params: IdParams,
    body: WithdrawOutboxItemRequest,
    response: TeamOutboxItemSchema,
    errors: ProblemDetailsSchema,
  },
] as const satisfies readonly ApiRoute[];

export const TRANSFER_BOOK_ROUTES = [
  {
    method: 'POST',
    path: '/transfer-books',
    body: CreateTransferBookRequest,
    response: TransferBookSchema,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/transfer-books/{id}',
    params: IdParams,
    response: TransferBookSchema,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/transfer-books/{id}/verify',
    params: IdParams,
    body: EmptyBody,
    response: TransferVerifyResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/transfer-books/{id}/inject',
    params: IdParams,
    body: InjectTransferBookRequest,
    response: InjectTransferBookResponse,
    approvalAction: 'brain.promote',
    errors: ProblemDetailsSchema,
  },
] as const satisfies readonly ApiRoute[];
