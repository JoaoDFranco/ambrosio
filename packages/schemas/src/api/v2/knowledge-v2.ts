// SPDX-License-Identifier: Apache-2.0
// Truth (changesets, contests, source events, decisions), Dream and library route tables.

import { Type, type Static, type TLiteral, type TUnion } from '@sinclair/typebox';

import {
  ClassificationSchema,
  CursorPage,
  Iso8601Schema,
  NamespacedKeySchema,
  PageQuerySchema,
  ProblemDetailsSchema,
  Sha256RefSchema,
  UnitRefSchema,
  UuidSchema,
} from '../../common';
import { BOOK_KINDS, BOOK_SHELVES, BookTagSchema } from '../../v2/book-ast';
import {
  BRAIN_MOUNT_KINDS,
  BindingAccessSchema,
  BrainKeySchema,
} from '../../v2/brain-binding-schemas';
import {
  DECISION_TRACE_DIRECTIONS,
  DecisionTraceNodeSchema,
} from '../../v2/decision-graph-schemas';
import { ProjectSlugSchema } from '../../v2/project-schemas';
import { SourceEventSchema } from '../../v2/source-event-v2';
import { UseLedgerEntrySchema } from '../../v2/use-ledger-v2';
import { BookKeyParams } from '../knowledge';
import { DreamRunListResponse } from '../learning';
import type { ApiRoute } from '../session';

const objectOptions = { additionalProperties: false as const };

type LiteralUnion<T extends readonly string[]> = TUnion<TLiteral<T[number]>[]>;

function literals<const T extends readonly string[]>(values: T): LiteralUnion<T> {
  return Type.Union(values.map((value) => Type.Literal(value)));
}

const IdParams = Type.Object({ id: UuidSchema }, objectOptions);

export const CHANGESET_STATUSES = [
  'staged',
  'published',
  'blocked',
  'reverted',
  'abandoned',
] as const;
export type ChangesetStatus = (typeof CHANGESET_STATUSES)[number];
export const ChangesetStatusSchema = literals(CHANGESET_STATUSES);

export const GATE_OUTCOMES = ['pass', 'quality_block', 'safety_block'] as const;
export type GateOutcome = (typeof GATE_OUTCOMES)[number];
export const GateOutcomeSchema = literals(GATE_OUTCOMES);

export const ChangesetSchema = Type.Object(
  {
    id: UuidSchema,
    status: ChangesetStatusSchema,
    proposalIds: Type.Array(UuidSchema),
    batchHash: Sha256RefSchema,
    gateOutcome: Type.Union([GateOutcomeSchema, Type.Null()]),
    createdAt: Iso8601Schema,
    publishedAt: Type.Union([Iso8601Schema, Type.Null()]),
  },
  objectOptions,
);
export type Changeset = Static<typeof ChangesetSchema>;

export const ListChangesetsQuery = Type.Composite(
  [PageQuerySchema, Type.Object({ status: Type.Optional(ChangesetStatusSchema) }, objectOptions)],
  objectOptions,
);
export type ListChangesetsQuery = Static<typeof ListChangesetsQuery>;

export const ChangesetListResponse = CursorPage(ChangesetSchema);
export type ChangesetListResponse = Static<typeof ChangesetListResponse>;

export const GateChangesetResponse = Type.Object(
  {
    id: UuidSchema,
    outcome: GateOutcomeSchema,
    failingQuestions: Type.Array(Type.String({ minLength: 1 })),
  },
  objectOptions,
);
export type GateChangesetResponse = Static<typeof GateChangesetResponse>;

export const PublishChangesetRequest = Type.Object(
  {
    approvalId: Type.Optional(UuidSchema),
    reason: Type.Optional(Type.String({ minLength: 1 })),
  },
  objectOptions,
);
export type PublishChangesetRequest = Static<typeof PublishChangesetRequest>;

export const RevertChangesetRequest = Type.Object({}, objectOptions);
export type RevertChangesetRequest = Static<typeof RevertChangesetRequest>;

export const CONTEST_STATUSES = ['pending', 'open', 'resolved'] as const;
export type ContestStatus = (typeof CONTEST_STATUSES)[number];
export const ContestStatusSchema = literals(CONTEST_STATUSES);

const ContestIncumbentSideSchema = Type.Object(
  {
    kind: Type.Literal('incumbent'),
    unitRef: UnitRefSchema,
    statement: Type.String({ minLength: 1 }),
  },
  objectOptions,
);

const ContestChallengerSideSchema = Type.Object(
  {
    kind: Type.Literal('challenger'),
    proposalId: UuidSchema,
    statement: Type.String({ minLength: 1 }),
  },
  objectOptions,
);

export const ContestSchema = Type.Object(
  {
    id: UuidSchema,
    status: ContestStatusSchema,
    unitKey: NamespacedKeySchema,
    sides: Type.Tuple([ContestIncumbentSideSchema, ContestChallengerSideSchema]),
    openedAt: Iso8601Schema,
  },
  objectOptions,
);
export type Contest = Static<typeof ContestSchema>;

export const ListContestsQuery = Type.Composite(
  [PageQuerySchema, Type.Object({ status: Type.Optional(ContestStatusSchema) }, objectOptions)],
  objectOptions,
);
export type ListContestsQuery = Static<typeof ListContestsQuery>;

export const ContestListResponse = CursorPage(ContestSchema);
export type ContestListResponse = Static<typeof ContestListResponse>;

export const CONTEST_RESOLUTION_BASES = ['evidence', 'authority', 'scope', 'verification'] as const;
export type ContestResolutionBasis = (typeof CONTEST_RESOLUTION_BASES)[number];

/** Recency is deliberately absent: it is never an accepted reason to prefer one side. */
const ResolveRejectContestSchema = Type.Object(
  {
    decision: Type.Literal('reject'),
    basis: literals(CONTEST_RESOLUTION_BASES),
    reason: Type.String({ minLength: 1 }),
  },
  objectOptions,
);

const ResolveSupersedeContestSchema = Type.Object(
  {
    decision: Type.Literal('supersede'),
    basis: literals(CONTEST_RESOLUTION_BASES),
    reason: Type.String({ minLength: 1 }),
  },
  objectOptions,
);

const ResolveCoexistContestSchema = Type.Object(
  {
    decision: Type.Literal('coexist'),
    basis: literals(CONTEST_RESOLUTION_BASES),
    reason: Type.String({ minLength: 1 }),
    refiningProposalId: UuidSchema,
  },
  objectOptions,
);

export const ResolveContestRequest = Type.Union([
  ResolveRejectContestSchema,
  ResolveSupersedeContestSchema,
  ResolveCoexistContestSchema,
]);
export type ResolveContestRequest = Static<typeof ResolveContestRequest>;

export const SOURCE_EVENT_REQUEST_KINDS = [
  'deleted',
  'corrected',
  'reclassified',
  'access_narrowed',
] as const;

const RecordSourceDeletedEventSchema = Type.Object(
  {
    kind: Type.Literal('deleted'),
    reason: Type.String({ minLength: 1 }),
  },
  objectOptions,
);

const RecordSourceCorrectedEventSchema = Type.Object(
  {
    kind: Type.Literal('corrected'),
    reason: Type.String({ minLength: 1 }),
  },
  objectOptions,
);

const RecordSourceReclassifiedEventSchema = Type.Object(
  {
    kind: Type.Literal('reclassified'),
    newClassification: ClassificationSchema,
    reason: Type.String({ minLength: 1 }),
  },
  objectOptions,
);

const RecordSourceAccessNarrowedEventSchema = Type.Object(
  {
    kind: Type.Literal('access_narrowed'),
    newClassification: ClassificationSchema,
    reason: Type.String({ minLength: 1 }),
  },
  objectOptions,
);

export const RecordSourceEventRequest = Type.Union([
  RecordSourceDeletedEventSchema,
  RecordSourceCorrectedEventSchema,
  RecordSourceReclassifiedEventSchema,
  RecordSourceAccessNarrowedEventSchema,
]);
export type RecordSourceEventRequest = Static<typeof RecordSourceEventRequest>;

export const PrivacyPurgeRequest = Type.Object(
  {
    target: Type.String({ minLength: 1 }),
    approvalId: Type.Optional(UuidSchema),
  },
  objectOptions,
);
export type PrivacyPurgeRequest = Static<typeof PrivacyPurgeRequest>;

const PRIVACY_PURGE_STATUSES = ['completed', 'pending_delete'] as const;

export const PrivacyPurgeResponse = Type.Object(
  {
    target: Type.String({ minLength: 1 }),
    unitsAffected: Type.Integer({ minimum: 0 }),
    residualStores: Type.Array(Type.String({ minLength: 1 })),
    status: literals(PRIVACY_PURGE_STATUSES),
    purgedAt: Iso8601Schema,
  },
  objectOptions,
);
export type PrivacyPurgeResponse = Static<typeof PrivacyPurgeResponse>;

export const UseLedgerQuery = Type.Composite(
  [
    PageQuerySchema,
    Type.Object(
      { unit: Type.Optional(NamespacedKeySchema), workItem: Type.Optional(UuidSchema) },
      objectOptions,
    ),
  ],
  objectOptions,
);
export type UseLedgerQuery = Static<typeof UseLedgerQuery>;

export const UseLedgerListResponse = CursorPage(UseLedgerEntrySchema);
export type UseLedgerListResponse = Static<typeof UseLedgerListResponse>;

export const DecisionKeyParams = Type.Object({ key: NamespacedKeySchema }, objectOptions);
export type DecisionKeyParams = Static<typeof DecisionKeyParams>;

export const DecisionChainQuery = Type.Object(
  {
    direction: literals(DECISION_TRACE_DIRECTIONS),
    maxHops: Type.Optional(Type.Integer({ minimum: 1, maximum: 10 })),
  },
  objectOptions,
);
export type DecisionChainQuery = Static<typeof DecisionChainQuery>;

export const DecisionChainResponse = Type.Object(
  {
    unitKey: NamespacedKeySchema,
    direction: literals(DECISION_TRACE_DIRECTIONS),
    nodes: Type.Array(DecisionTraceNodeSchema),
  },
  objectOptions,
);
export type DecisionChainResponse = Static<typeof DecisionChainResponse>;

export const DecisionPrecedentsQuery = Type.Object(
  {
    q: Type.String({ minLength: 1 }),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20, default: 5 })),
  },
  objectOptions,
);
export type DecisionPrecedentsQuery = Static<typeof DecisionPrecedentsQuery>;

export const DecisionPrecedentsResponse = Type.Object(
  {
    items: Type.Array(
      Type.Object(
        {
          unitKey: NamespacedKeySchema,
          statement: Type.String({ minLength: 1 }),
          similarity: Type.Number({ minimum: 0, maximum: 1 }),
        },
        objectOptions,
      ),
    ),
  },
  objectOptions,
);
export type DecisionPrecedentsResponse = Static<typeof DecisionPrecedentsResponse>;

export const PROV_O_FORMATS = ['jsonld', 'turtle'] as const;
export type ProvOFormat = (typeof PROV_O_FORMATS)[number];

export const ProvOExportQuery = Type.Object(
  {
    unit: Type.Optional(NamespacedKeySchema),
    format: Type.Optional(literals(PROV_O_FORMATS)),
  },
  objectOptions,
);
export type ProvOExportQuery = Static<typeof ProvOExportQuery>;

export const TRUTH_ROUTES = [
  {
    method: 'GET',
    path: '/changesets',
    query: ListChangesetsQuery,
    response: ChangesetListResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/changesets/{id}',
    params: IdParams,
    response: ChangesetSchema,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/changesets/{id}/gate',
    params: IdParams,
    response: GateChangesetResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/changesets/{id}/publish',
    params: IdParams,
    body: PublishChangesetRequest,
    response: ChangesetSchema,
    approvalAction: 'changeset.override_quality',
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/changesets/{id}/revert',
    params: IdParams,
    body: RevertChangesetRequest,
    response: ChangesetSchema,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/contests',
    query: ListContestsQuery,
    response: ContestListResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/contests/{id}',
    params: IdParams,
    response: ContestSchema,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/contests/{id}/resolution',
    params: IdParams,
    body: ResolveContestRequest,
    response: ContestSchema,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/sources/{id}/events',
    params: IdParams,
    body: RecordSourceEventRequest,
    response: SourceEventSchema,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/privacy/purge',
    body: PrivacyPurgeRequest,
    response: PrivacyPurgeResponse,
    approvalAction: 'privacy.purge',
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/use-ledger',
    query: UseLedgerQuery,
    response: UseLedgerListResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/decisions/precedents',
    query: DecisionPrecedentsQuery,
    response: DecisionPrecedentsResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/decisions/{key}/chain',
    params: DecisionKeyParams,
    query: DecisionChainQuery,
    response: DecisionChainResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/exports/prov-o',
    query: ProvOExportQuery,
    errors: ProblemDetailsSchema,
  },
] as const satisfies readonly ApiRoute[];

export const DREAM_MODES = ['wake_catchup', 'quick', 'full', 'stage'] as const;
export type DreamMode = (typeof DREAM_MODES)[number];
export const DreamModeSchema = literals(DREAM_MODES);

export const StartDreamStageRunRequest = Type.Object(
  {
    mode: DreamModeSchema,
    stage: Type.Optional(Type.Integer({ minimum: 1, maximum: 7 })),
  },
  objectOptions,
);
export type StartDreamStageRunRequest = Static<typeof StartDreamStageRunRequest>;

export const DreamRunStartedResponse = Type.Object(
  {
    id: UuidSchema,
    mode: DreamModeSchema,
    status: Type.String({ minLength: 1 }),
    startedAt: Iso8601Schema,
  },
  objectOptions,
);
export type DreamRunStartedResponse = Static<typeof DreamRunStartedResponse>;

export const DREAM_STATES = ['idle', 'running', 'paused'] as const;

export const DreamStatusResponse = Type.Object(
  {
    state: literals(DREAM_STATES),
    stage: Type.Union([Type.Integer({ minimum: 1, maximum: 7 }), Type.Null()]),
    cursor: Type.Union([Type.String(), Type.Null()]),
    leaseEpoch: Type.Integer({ minimum: 0 }),
  },
  objectOptions,
);
export type DreamStatusResponse = Static<typeof DreamStatusResponse>;

export const DREAM_EVENT_TYPES = [
  'stage_started',
  'stage_committed',
  'paused',
  'completed',
  'failed',
] as const;
export type DreamEventType = (typeof DREAM_EVENT_TYPES)[number];

export const PauseDreamRequest = Type.Object({}, objectOptions);
export const ResumeDreamRequest = Type.Object({}, objectOptions);

export const DreamTimerResponse = Type.Object(
  {
    installed: Type.Boolean(),
    platform: Type.String({ minLength: 1 }),
    nextFireAt: Type.Union([Iso8601Schema, Type.Null()]),
  },
  objectOptions,
);
export type DreamTimerResponse = Static<typeof DreamTimerResponse>;

export const InstallDreamTimerRequest = Type.Object(
  {
    hour: Type.Integer({ minimum: 0, maximum: 23 }),
    minute: Type.Integer({ minimum: 0, maximum: 59 }),
    approvalId: Type.Optional(UuidSchema),
  },
  objectOptions,
);
export type InstallDreamTimerRequest = Static<typeof InstallDreamTimerRequest>;

export const DREAM_ROUTES = [
  {
    method: 'POST',
    path: '/dream/runs',
    body: StartDreamStageRunRequest,
    response: DreamRunStartedResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/dream/runs',
    query: PageQuerySchema,
    response: DreamRunListResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/dream/status',
    response: DreamStatusResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/dream/pause',
    body: PauseDreamRequest,
    response: DreamStatusResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/dream/resume',
    body: ResumeDreamRequest,
    response: DreamStatusResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/dream/events',
    sse: true,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/dream/timers',
    response: DreamTimerResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/dream/timers',
    body: InstallDreamTimerRequest,
    response: DreamTimerResponse,
    approvalAction: 'files.write_outside',
    errors: ProblemDetailsSchema,
  },
  {
    method: 'DELETE',
    path: '/dream/timers',
    response: DreamTimerResponse,
    errors: ProblemDetailsSchema,
  },
] as const satisfies readonly ApiRoute[];

const LibraryCollectionSchema = Type.String({ minLength: 1 });

export const LibraryBookSummarySchema = Type.Object(
  {
    key: NamespacedKeySchema,
    title: Type.String({ minLength: 1 }),
    kind: literals(BOOK_KINDS),
    shelf: literals(BOOK_SHELVES),
    collections: Type.Array(LibraryCollectionSchema),
    tags: Type.Array(BookTagSchema),
    updatedAt: Iso8601Schema,
  },
  objectOptions,
);
export type LibraryBookSummary = Static<typeof LibraryBookSummarySchema>;

export const ListLibraryBooksQuery = Type.Composite(
  [
    PageQuerySchema,
    Type.Object(
      {
        shelf: Type.Optional(literals(BOOK_SHELVES)),
        collection: Type.Optional(LibraryCollectionSchema),
        tag: Type.Optional(BookTagSchema),
        facet: Type.Optional(Type.String({ minLength: 1 })),
      },
      objectOptions,
    ),
  ],
  objectOptions,
);
export type ListLibraryBooksQuery = Static<typeof ListLibraryBooksQuery>;

export const LibraryBookListResponse = CursorPage(LibraryBookSummarySchema);
export type LibraryBookListResponse = Static<typeof LibraryBookListResponse>;

export const LibraryBookResponse = Type.Object(
  {
    book: LibraryBookSummarySchema,
    ast: Type.Unknown({
      description:
        'Book tree that satisfies the book tree schema; left open here because the recursive tree schema cannot be used as a serialisation schema.',
    }),
    astHash: Sha256RefSchema,
  },
  objectOptions,
);
export type LibraryBookResponse = Static<typeof LibraryBookResponse>;

export const BOOK_IMPORT_FORMATS = ['md', 'html'] as const;
export const BOOK_EXPORT_FORMATS = ['md', 'html'] as const;
export type BookExportFormat = (typeof BOOK_EXPORT_FORMATS)[number];

export const ImportLibraryBookRequest = Type.Object(
  {
    format: literals(BOOK_IMPORT_FORMATS),
    content: Type.String({ minLength: 1 }),
    key: Type.Optional(NamespacedKeySchema),
  },
  objectOptions,
);
export type ImportLibraryBookRequest = Static<typeof ImportLibraryBookRequest>;

export const ImportLibraryBookResponse = Type.Object(
  {
    key: NamespacedKeySchema,
    astHash: Sha256RefSchema,
    roundTripHash: Sha256RefSchema,
  },
  objectOptions,
);
export type ImportLibraryBookResponse = Static<typeof ImportLibraryBookResponse>;

export const ExportLibraryBookQuery = Type.Object(
  { format: Type.Optional(literals(BOOK_EXPORT_FORMATS)) },
  objectOptions,
);
export type ExportLibraryBookQuery = Static<typeof ExportLibraryBookQuery>;

export const PlaceLibraryBookRequest = Type.Object(
  {
    shelf: Type.Optional(literals(BOOK_SHELVES)),
    collections: Type.Array(LibraryCollectionSchema),
    tags: Type.Array(BookTagSchema),
  },
  objectOptions,
);
export type PlaceLibraryBookRequest = Static<typeof PlaceLibraryBookRequest>;

export const ProjectSlugParams = Type.Object({ slug: ProjectSlugSchema }, objectOptions);
export type ProjectSlugParams = Static<typeof ProjectSlugParams>;

export const ProjectBookMountParams = Type.Object(
  { slug: ProjectSlugSchema, key: NamespacedKeySchema },
  objectOptions,
);
export type ProjectBookMountParams = Static<typeof ProjectBookMountParams>;

export const MountProjectBookRequest = Type.Object(
  {
    key: NamespacedKeySchema,
    access: Type.Optional(BindingAccessSchema),
  },
  objectOptions,
);
export type MountProjectBookRequest = Static<typeof MountProjectBookRequest>;

export const ProjectBookMountResponse = Type.Object(
  {
    projectSlug: ProjectSlugSchema,
    key: NamespacedKeySchema,
    access: BindingAccessSchema,
    mountedAt: Iso8601Schema,
  },
  objectOptions,
);
export type ProjectBookMountResponse = Static<typeof ProjectBookMountResponse>;

export const QUANTISATIONS = ['float32', 'halfvec', 'int8_binary_rescore'] as const;
export type Quantisation = (typeof QUANTISATIONS)[number];
export const QuantisationSchema = literals(QUANTISATIONS);

export const BRAIN_INDEX_STATUSES = ['active', 'shadow', 'retired'] as const;
export const BrainIndexStatusSchema = literals(BRAIN_INDEX_STATUSES);

export const BrainIndexSchema = Type.Object(
  {
    id: UuidSchema,
    brainKey: BrainKeySchema,
    mountKind: literals(BRAIN_MOUNT_KINDS),
    quantisation: QuantisationSchema,
    status: BrainIndexStatusSchema,
    createdAt: Iso8601Schema,
  },
  objectOptions,
);
export type BrainIndex = Static<typeof BrainIndexSchema>;

export const BrainIndexListResponse = Type.Object(
  { items: Type.Array(BrainIndexSchema) },
  objectOptions,
);
export type BrainIndexListResponse = Static<typeof BrainIndexListResponse>;

export const ReindexBrainRequest = Type.Object(
  {
    quantisation: QuantisationSchema,
    brainKey: Type.Optional(BrainKeySchema),
  },
  objectOptions,
);
export type ReindexBrainRequest = Static<typeof ReindexBrainRequest>;

export const ReindexBrainResponse = Type.Object(
  {
    shadowId: UuidSchema,
    evalPassed: Type.Boolean(),
    swapped: Type.Boolean(),
  },
  objectOptions,
);
export type ReindexBrainResponse = Static<typeof ReindexBrainResponse>;

export const DlqItemSchema = Type.Object(
  {
    id: UuidSchema,
    stage: Type.String({ minLength: 1 }),
    error: Type.String(),
    attempts: Type.Integer({ minimum: 0 }),
    failedAt: Iso8601Schema,
  },
  objectOptions,
);
export type DlqItem = Static<typeof DlqItemSchema>;

export const DlqListResponse = CursorPage(DlqItemSchema);
export type DlqListResponse = Static<typeof DlqListResponse>;

export const ReplayDlqItemResponse = Type.Object(
  { id: UuidSchema, requeuedId: UuidSchema },
  objectOptions,
);
export type ReplayDlqItemResponse = Static<typeof ReplayDlqItemResponse>;

export const LIBRARY_ROUTES = [
  {
    method: 'GET',
    path: '/library/books',
    query: ListLibraryBooksQuery,
    response: LibraryBookListResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/library/books/import',
    body: ImportLibraryBookRequest,
    response: ImportLibraryBookResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/library/books/{key}',
    params: BookKeyParams,
    response: LibraryBookResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/library/books/{key}/export',
    params: BookKeyParams,
    query: ExportLibraryBookQuery,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'PUT',
    path: '/library/books/{key}/placement',
    params: BookKeyParams,
    body: PlaceLibraryBookRequest,
    response: LibraryBookSummarySchema,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/projects/{slug}/book-mounts',
    params: ProjectSlugParams,
    body: MountProjectBookRequest,
    response: ProjectBookMountResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'DELETE',
    path: '/projects/{slug}/book-mounts/{key}',
    params: ProjectBookMountParams,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/brain/indexes',
    response: BrainIndexListResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/brain/indexes/reindex',
    body: ReindexBrainRequest,
    response: ReindexBrainResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/brain/indexes/{id}/rollback',
    params: IdParams,
    response: BrainIndexSchema,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/ingest/dlq',
    query: PageQuerySchema,
    response: DlqListResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/ingest/dlq/{id}/replay',
    params: IdParams,
    response: ReplayDlqItemResponse,
    errors: ProblemDetailsSchema,
  },
] as const satisfies readonly ApiRoute[];
