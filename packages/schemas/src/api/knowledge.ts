// SPDX-License-Identifier: Apache-2.0
// Knowledge units, proposals, ingest, book, explainers, claims and maintenance API DTOs.

import { Type, type Static } from '@sinclair/typebox';

import {
  CLASSIFICATIONS,
  ClassificationSchema,
  CursorPage,
  GitShaSchema,
  Iso8601Schema,
  NamespacedKeySchema,
  PageQuerySchema,
  ProblemDetailsSchema,
  UnitRefSchema,
  UuidSchema,
} from '../common';
import { ExplainerDocument } from '../messages/explainer';
import { KnowledgeUnit, KU_STATUSES } from '../messages/knowledge-unit';
import { Proposal } from '../messages/proposal';
import type { ApiRoute } from './session';

const objectOptions = { additionalProperties: false as const };

const INGEST_CLASSIFICATIONS = CLASSIFICATIONS.filter((value) => value !== 'restricted');
const IngestClassificationSchema = Type.Union(
  INGEST_CLASSIFICATIONS.map((value) => Type.Literal(value)),
);

export const CreateSourceRequest = Type.Object(
  {
    uri: Type.String({ minLength: 1 }),
    title: Type.String({ minLength: 1 }),
    classification: IngestClassificationSchema,
  },
  objectOptions,
);
export type CreateSourceRequest = Static<typeof CreateSourceRequest>;

export const SourceResponse = Type.Object(
  {
    id: UuidSchema,
    uri: Type.String({ minLength: 1 }),
    title: Type.String({ minLength: 1 }),
    classification: ClassificationSchema,
    createdAt: Iso8601Schema,
  },
  objectOptions,
);
export type SourceResponse = Static<typeof SourceResponse>;

const KuStatusFilterSchema = Type.Union(KU_STATUSES.map((value) => Type.Literal(value)));

export const ListUnitsQuery = Type.Composite(
  [
    PageQuerySchema,
    Type.Object(
      {
        q: Type.Optional(Type.String()),
        flavour: Type.Optional(Type.String({ minLength: 1 })),
        scope: Type.Optional(Type.String({ minLength: 1 })),
        status: Type.Optional(KuStatusFilterSchema),
      },
      objectOptions,
    ),
  ],
  objectOptions,
);
export type ListUnitsQuery = Static<typeof ListUnitsQuery>;

export const UnitListResponse = CursorPage(KnowledgeUnit);
export type UnitListResponse = Static<typeof UnitListResponse>;

export const UnitKeyParams = Type.Object({ key: NamespacedKeySchema }, objectOptions);
export type UnitKeyParams = Static<typeof UnitKeyParams>;

export const UnitResponse = Type.Object(
  {
    unit: KnowledgeUnit,
  },
  objectOptions,
);
export type UnitResponse = Static<typeof UnitResponse>;

export const UnitHistoryResponse = Type.Object(
  {
    key: NamespacedKeySchema,
    revisions: Type.Array(
      Type.Object(
        {
          ref: UnitRefSchema,
          at: Iso8601Schema,
          summary: Type.String(),
        },
        objectOptions,
      ),
    ),
  },
  objectOptions,
);
export type UnitHistoryResponse = Static<typeof UnitHistoryResponse>;

export const TopicPageResponse = Type.Object(
  {
    key: NamespacedKeySchema,
    title: Type.String({ minLength: 1 }),
    units: Type.Array(KnowledgeUnit),
  },
  objectOptions,
);
export type TopicPageResponse = Static<typeof TopicPageResponse>;

export const ListProposalsQuery = PageQuerySchema;
export type ListProposalsQuery = Static<typeof ListProposalsQuery>;

export const ProposalResponse = Type.Object(
  {
    id: UuidSchema,
    proposal: Proposal,
  },
  objectOptions,
);
export type ProposalResponse = Static<typeof ProposalResponse>;

export const ProposalListResponse = CursorPage(ProposalResponse);
export type ProposalListResponse = Static<typeof ProposalListResponse>;

export const ProposalParams = Type.Object({ id: UuidSchema }, objectOptions);
export type ProposalParams = Static<typeof ProposalParams>;

const DecideProposalAcceptSchema = Type.Object({ decision: Type.Literal('accept') }, objectOptions);

const DecideProposalRejectSchema = Type.Object(
  {
    decision: Type.Literal('reject'),
    reason: Type.Optional(Type.String()),
  },
  objectOptions,
);

const DecideProposalEditSchema = Type.Object(
  {
    decision: Type.Literal('edit'),
    statement: Type.String({ minLength: 1 }),
    body: Type.String({ minLength: 1 }),
  },
  objectOptions,
);

const DecideProposalMergeSchema = Type.Object(
  {
    decision: Type.Literal('merge'),
    intoUnitKey: NamespacedKeySchema,
  },
  objectOptions,
);

export const DecideProposalRequest = Type.Union([
  DecideProposalAcceptSchema,
  DecideProposalRejectSchema,
  DecideProposalEditSchema,
  DecideProposalMergeSchema,
]);
export type DecideProposalRequest = Static<typeof DecideProposalRequest>;

export const IngestRequestFields = Type.Object(
  {
    sourceId: Type.Optional(UuidSchema),
    note: Type.Optional(Type.String()),
  },
  objectOptions,
);
export type IngestRequestFields = Static<typeof IngestRequestFields>;

export const IngestMultipartRequest = Type.Object(
  {
    sourceId: Type.Optional(UuidSchema),
    note: Type.Optional(Type.String()),
    file: Type.String({ contentEncoding: 'binary' }),
  },
  objectOptions,
);
export type IngestMultipartRequest = Static<typeof IngestMultipartRequest>;

export const IngestResponse = Type.Object(
  {
    id: UuidSchema,
    status: Type.String({ minLength: 1 }),
    startedAt: Iso8601Schema,
  },
  objectOptions,
);
export type IngestResponse = Static<typeof IngestResponse>;

export const IngestParams = Type.Object({ id: UuidSchema }, objectOptions);
export type IngestParams = Static<typeof IngestParams>;

export const IngestProposalListResponse = CursorPage(ProposalResponse);
export type IngestProposalListResponse = Static<typeof IngestProposalListResponse>;

export const BookShelvesResponse = Type.Object(
  {
    shelves: Type.Array(
      Type.Object(
        {
          key: NamespacedKeySchema,
          title: Type.String({ minLength: 1 }),
          unitCount: Type.Integer({ minimum: 0 }),
        },
        objectOptions,
      ),
    ),
  },
  objectOptions,
);
export type BookShelvesResponse = Static<typeof BookShelvesResponse>;

export const BookPageParams = Type.Object({ unitId: UuidSchema }, objectOptions);
export type BookPageParams = Static<typeof BookPageParams>;

export const BookPageResponse = Type.Object(
  {
    unitId: UuidSchema,
    title: Type.String({ minLength: 1 }),
    markdown: Type.String(),
  },
  objectOptions,
);
export type BookPageResponse = Static<typeof BookPageResponse>;

export const BookKeyParams = Type.Object({ key: NamespacedKeySchema }, objectOptions);
export type BookKeyParams = Static<typeof BookKeyParams>;

export const UpdateBookOutlineRequest = Type.Object(
  {
    outline: Type.String({ minLength: 1 }),
  },
  objectOptions,
);
export type UpdateBookOutlineRequest = Static<typeof UpdateBookOutlineRequest>;

export const BookOutlineResponse = Type.Object(
  {
    key: NamespacedKeySchema,
    outline: Type.String(),
    updatedAt: Iso8601Schema,
  },
  objectOptions,
);
export type BookOutlineResponse = Static<typeof BookOutlineResponse>;

export const CreateExplainerRequest = Type.Object(
  {
    subjectKind: Type.String({ minLength: 1 }),
    subjectRef: Type.String({ minLength: 1 }),
    prompt: Type.Optional(Type.String()),
  },
  objectOptions,
);
export type CreateExplainerRequest = Static<typeof CreateExplainerRequest>;

export const ExplainerResponse = Type.Object(
  {
    id: UuidSchema,
    document: ExplainerDocument,
    createdAt: Iso8601Schema,
  },
  objectOptions,
);
export type ExplainerResponse = Static<typeof ExplainerResponse>;

export const ExplainerParams = Type.Object({ id: UuidSchema }, objectOptions);
export type ExplainerParams = Static<typeof ExplainerParams>;

export const PromoteExplainerRequest = Type.Object(
  {
    reviewNote: Type.String({ minLength: 1 }),
  },
  objectOptions,
);
export type PromoteExplainerRequest = Static<typeof PromoteExplainerRequest>;

export const ListClaimsQuery = Type.Composite(
  [
    PageQuerySchema,
    Type.Object(
      {
        unit: Type.Optional(NamespacedKeySchema),
      },
      objectOptions,
    ),
  ],
  objectOptions,
);
export type ListClaimsQuery = Static<typeof ListClaimsQuery>;

const VerifiedClaimCheckSchema = Type.Object(
  {
    id: UuidSchema,
    claim: Type.String({ minLength: 1 }),
    verdict: Type.Literal('verified'),
    sha: GitShaSchema,
    checkedAt: Iso8601Schema,
  },
  objectOptions,
);

const OtherClaimCheckSchema = Type.Object(
  {
    id: UuidSchema,
    claim: Type.String({ minLength: 1 }),
    verdict: Type.Union([
      Type.Literal('unsupported'),
      Type.Literal('contradicted'),
      Type.Literal('unknown'),
    ]),
    sha: Type.Optional(GitShaSchema),
    checkedAt: Iso8601Schema,
  },
  objectOptions,
);

const ClaimCheckItemSchema = Type.Union([VerifiedClaimCheckSchema, OtherClaimCheckSchema]);

export const ClaimCheckListResponse = CursorPage(ClaimCheckItemSchema);
export type ClaimCheckListResponse = Static<typeof ClaimCheckListResponse>;

export const StartSweepRequest = Type.Object({}, objectOptions);
export type StartSweepRequest = Static<typeof StartSweepRequest>;

export const SweepRunResponse = Type.Object(
  {
    id: UuidSchema,
    status: Type.String({ minLength: 1 }),
    startedAt: Iso8601Schema,
  },
  objectOptions,
);
export type SweepRunResponse = Static<typeof SweepRunResponse>;

const MaintenanceReportSummarySchema = Type.Object(
  {
    id: UuidSchema,
    kind: Type.String({ minLength: 1 }),
    createdAt: Iso8601Schema,
  },
  objectOptions,
);

export const MaintenanceReportListResponse = CursorPage(MaintenanceReportSummarySchema);
export type MaintenanceReportListResponse = Static<typeof MaintenanceReportListResponse>;

export const KNOWLEDGE_ROUTES = [
  {
    method: 'POST',
    path: '/sources',
    body: CreateSourceRequest,
    response: SourceResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/units',
    query: ListUnitsQuery,
    response: UnitListResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/units/{key}',
    params: UnitKeyParams,
    response: UnitResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/units/{key}/history',
    params: UnitKeyParams,
    response: UnitHistoryResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/topics/{key}',
    params: UnitKeyParams,
    response: TopicPageResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/proposals',
    query: ListProposalsQuery,
    response: ProposalListResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/proposals/{id}/decision',
    params: ProposalParams,
    body: DecideProposalRequest,
    response: ProposalResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/ingest',
    body: IngestMultipartRequest,
    bodyEncoding: 'multipart/form-data',
    response: IngestResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/ingest/{id}/proposals',
    params: IngestParams,
    query: PageQuerySchema,
    response: IngestProposalListResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/book/shelves',
    response: BookShelvesResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/book/pages/{unitId}',
    params: BookPageParams,
    response: BookPageResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'PUT',
    path: '/book/books/{key}/outline',
    params: BookKeyParams,
    body: UpdateBookOutlineRequest,
    response: BookOutlineResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/explainers',
    body: CreateExplainerRequest,
    response: ExplainerResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/explainers/{id}',
    params: ExplainerParams,
    response: ExplainerResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/explainers/{id}/export.html',
    params: ExplainerParams,
    responseMediaType: 'text/html',
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/explainers/{id}/promote',
    params: ExplainerParams,
    body: PromoteExplainerRequest,
    response: ProposalResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/claims',
    query: ListClaimsQuery,
    response: ClaimCheckListResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/sweeps',
    body: StartSweepRequest,
    response: SweepRunResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/maintenance/reports',
    query: PageQuerySchema,
    response: MaintenanceReportListResponse,
    errors: ProblemDetailsSchema,
  },
] as const satisfies readonly ApiRoute[];
