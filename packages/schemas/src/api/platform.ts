// SPDX-License-Identifier: Apache-2.0
// Platform API DTOs: approvals, audit, settings, outbox, SQL, ecosystem, exports and chats.

import { Type, type Static, type TSchema } from '@sinclair/typebox';

import { ApprovalActionSchema, ApprovalBindingSchema, ApprovalViewSchema } from '../approvals';
import {
  BagLayerSchema,
  CursorPage,
  IdSchema,
  Iso8601Schema,
  IsoDateSchema,
  LayerSchema,
  PageQuerySchema,
  ProblemDetailsSchema,
  Sha256RefSchema,
  UuidSchema,
} from '../common';
import { AgentEvent, CHAT_KINDS } from '../runtime/agent-events';
import { EcosystemManifestEntry, ECOSYSTEM_DECISIONS } from '../messages/ecosystem-entry';
import { EventEnvelope } from '../messages/event-envelope';
import { ModelProfiles, MODEL_JOB_TYPES } from '../messages/model-profiles';
import { SlackOutboxMessage } from '../messages/slack-outbox';
import { SETTING_KEYS, SETTINGS } from '../settings';
import { TOGGLE_KEYS, ToggleModeSchema } from '../toggles';
import type { ApiRoute } from './session';

const objectOptions = { additionalProperties: false as const };

function settingValueProperties(required: boolean): Record<string, TSchema> {
  const props: Record<string, TSchema> = {};
  for (const key of SETTING_KEYS) {
    const field = SETTINGS[key].schema;
    props[key] = required ? field : Type.Optional(field);
  }
  return props;
}

export const ApprovalParams = Type.Object({ id: UuidSchema }, objectOptions);
export type ApprovalParams = Static<typeof ApprovalParams>;

export const CreateApprovalRequest = Type.Object(
  {
    action: ApprovalActionSchema,
    payload: Type.Unknown(),
    binding: Type.Optional(ApprovalBindingSchema),
  },
  objectOptions,
);
export type CreateApprovalRequest = Static<typeof CreateApprovalRequest>;

export const ApprovalResponse = ApprovalViewSchema;
export type ApprovalResponse = Static<typeof ApprovalResponse>;

export const ListAuditQuery = Type.Composite([
  PageQuerySchema,
  Type.Object(
    {
      type: Type.Optional(Type.String({ minLength: 1 })),
      aggregate: Type.Optional(Type.String({ minLength: 1 })),
      aggregateId: Type.Optional(Type.String({ minLength: 1 })),
    },
    objectOptions,
  ),
]);
export type ListAuditQuery = Static<typeof ListAuditQuery>;

export const AuditListResponse = CursorPage(EventEnvelope);
export type AuditListResponse = Static<typeof AuditListResponse>;

export const EventStreamQuery = Type.Object(
  {
    after: Type.Optional(Iso8601Schema),
  },
  objectOptions,
);
export type EventStreamQuery = Static<typeof EventStreamQuery>;

export const TogglesResponse = Type.Object(
  {
    items: Type.Array(
      Type.Object(
        {
          key: Type.Union(TOGGLE_KEYS.map((key) => Type.Literal(key))),
          mode: ToggleModeSchema,
          locked: Type.Boolean(),
          setByLayer: LayerSchema,
        },
        objectOptions,
      ),
    ),
  },
  objectOptions,
);
export type TogglesResponse = Static<typeof TogglesResponse>;

export const SettingsResponse = Type.Object(
  {
    values: Type.Object(settingValueProperties(true), objectOptions),
  },
  objectOptions,
);
export type SettingsResponse = Static<typeof SettingsResponse>;

export const UpdateSettingsRequest = Type.Object(
  {
    values: Type.Object(settingValueProperties(false), objectOptions),
  },
  objectOptions,
);
export type UpdateSettingsRequest = Static<typeof UpdateSettingsRequest>;

export const WorkspacesResponse = Type.Object(
  {
    items: Type.Array(
      Type.Object(
        {
          key: Type.String({ minLength: 1 }),
          name: Type.String({ minLength: 1 }),
        },
        objectOptions,
      ),
    ),
  },
  objectOptions,
);
export type WorkspacesResponse = Static<typeof WorkspacesResponse>;

export const ModelsResponse = Type.Object(
  {
    profiles: ModelProfiles,
  },
  objectOptions,
);
export type ModelsResponse = Static<typeof ModelsResponse>;

export const CreateBakeoffRequest = Type.Object(
  {
    job: Type.Union(MODEL_JOB_TYPES.map((value) => Type.Literal(value))),
  },
  objectOptions,
);
export type CreateBakeoffRequest = Static<typeof CreateBakeoffRequest>;

export const BakeoffResponse = Type.Object(
  {
    id: UuidSchema,
    job: Type.Union(MODEL_JOB_TYPES.map((value) => Type.Literal(value))),
    status: Type.String({ minLength: 1 }),
    startedAt: Iso8601Schema,
  },
  objectOptions,
);
export type BakeoffResponse = Static<typeof BakeoffResponse>;

export const CreateOutboxMessageRequest = Type.Object(
  {
    destination: SlackOutboxMessage.properties.destination,
    text: Type.String(),
    blocks: Type.Optional(Type.Union([Type.Null(), Type.Array(Type.Unknown())])),
    source: SlackOutboxMessage.properties.source,
  },
  objectOptions,
);
export type CreateOutboxMessageRequest = Static<typeof CreateOutboxMessageRequest>;

export const OutboxMessageResponse = SlackOutboxMessage;
export type OutboxMessageResponse = Static<typeof OutboxMessageResponse>;

export const OutboxListResponse = CursorPage(SlackOutboxMessage);
export type OutboxListResponse = Static<typeof OutboxListResponse>;

export const OutboxMessageParams = Type.Object({ id: IdSchema }, objectOptions);
export type OutboxMessageParams = Static<typeof OutboxMessageParams>;

export const ApproveOutboxMessageRequest = Type.Object(
  {
    approvalId: UuidSchema,
  },
  objectOptions,
);
export type ApproveOutboxMessageRequest = Static<typeof ApproveOutboxMessageRequest>;

export const SendOutboxMessageRequest = Type.Object({}, objectOptions);
export type SendOutboxMessageRequest = Static<typeof SendOutboxMessageRequest>;

export const SendOutboxMessageResponse = Type.Object(
  {
    delivery: Type.Union([Type.Literal('posted'), Type.Literal('copy_and_link')]),
    message: SlackOutboxMessage,
    deepLink: Type.Optional(Type.String({ minLength: 1 })),
  },
  objectOptions,
);
export type SendOutboxMessageResponse = Static<typeof SendOutboxMessageResponse>;

export const CreateSqlQuestionRequest = Type.Object(
  {
    question: Type.String({ minLength: 1 }),
    target: Type.Optional(Type.String({ minLength: 1 })),
  },
  objectOptions,
);
export type CreateSqlQuestionRequest = Static<typeof CreateSqlQuestionRequest>;

export const SqlQueryResponse = Type.Object(
  {
    id: UuidSchema,
    question: Type.String({ minLength: 1 }),
    sql: Type.String(),
    dialect: Type.String({ minLength: 1 }),
    target: Type.String({ minLength: 1 }),
    validation: Type.String({ minLength: 1 }),
    executed: Type.Boolean(),
    verifiedUnitId: Type.Union([UuidSchema, Type.Null()]),
  },
  objectOptions,
);
export type SqlQueryResponse = Static<typeof SqlQueryResponse>;

export const SqlQueryParams = Type.Object({ id: UuidSchema }, objectOptions);
export type SqlQueryParams = Static<typeof SqlQueryParams>;

export const ExecuteSqlRequest = Type.Object(
  {
    approvalId: UuidSchema,
  },
  objectOptions,
);
export type ExecuteSqlRequest = Static<typeof ExecuteSqlRequest>;

export const SqlResultResponse = Type.Object(
  {
    columns: Type.Array(Type.String()),
    rows: Type.Array(Type.Array(Type.Unknown())),
    rowCount: Type.Integer({ minimum: 0 }),
    truncated: Type.Boolean(),
  },
  objectOptions,
);
export type SqlResultResponse = Static<typeof SqlResultResponse>;

export const CreateEcosystemScanRequest = Type.Object({}, objectOptions);
export type CreateEcosystemScanRequest = Static<typeof CreateEcosystemScanRequest>;

export const EcosystemScanResponse = Type.Object(
  {
    id: UuidSchema,
    scannedAt: Iso8601Schema,
    entries: Type.Array(EcosystemManifestEntry),
  },
  objectOptions,
);
export type EcosystemScanResponse = Static<typeof EcosystemScanResponse>;

export const EcosystemScanParams = Type.Object({ id: UuidSchema }, objectOptions);
export type EcosystemScanParams = Static<typeof EcosystemScanParams>;

const EcosystemDecisionSchema = Type.Union(ECOSYSTEM_DECISIONS.map((value) => Type.Literal(value)));

export const RecordEcosystemDecisionsRequest = Type.Object(
  {
    scanId: UuidSchema,
    decisions: Type.Array(
      Type.Object(
        {
          path: Type.String({ minLength: 1 }),
          decision: EcosystemDecisionSchema,
        },
        objectOptions,
      ),
      { minItems: 1 },
    ),
  },
  objectOptions,
);
export type RecordEcosystemDecisionsRequest = Static<typeof RecordEcosystemDecisionsRequest>;

export const ApplyEcosystemRequest = Type.Object(
  {
    approvalId: UuidSchema,
  },
  objectOptions,
);
export type ApplyEcosystemRequest = Static<typeof ApplyEcosystemRequest>;

export const RestoreEcosystemRequest = Type.Object(
  {
    date: IsoDateSchema,
  },
  objectOptions,
);
export type RestoreEcosystemRequest = Static<typeof RestoreEcosystemRequest>;

export const EcosystemApplyResponse = Type.Object(
  {
    applied: Type.Integer({ minimum: 0 }),
    archiveDate: IsoDateSchema,
  },
  objectOptions,
);
export type EcosystemApplyResponse = Static<typeof EcosystemApplyResponse>;

export const CreateExportRequest = Type.Object(
  {
    kind: Type.String({ minLength: 1 }),
    targetVisibility: Type.Optional(BagLayerSchema),
    approvalId: Type.Optional(UuidSchema),
    filter: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  },
  objectOptions,
);
export type CreateExportRequest = Static<typeof CreateExportRequest>;

export const ExportResponse = Type.Object(
  {
    id: UuidSchema,
    kind: Type.String({ minLength: 1 }),
    status: Type.String({ minLength: 1 }),
    createdAt: Iso8601Schema,
  },
  objectOptions,
);
export type ExportResponse = Static<typeof ExportResponse>;

const ExportListItemSchema = Type.Object(
  {
    id: UuidSchema,
    kind: Type.String({ minLength: 1 }),
    status: Type.String({ minLength: 1 }),
    createdAt: Iso8601Schema,
  },
  objectOptions,
);

export const ExportListResponse = CursorPage(ExportListItemSchema);
export type ExportListResponse = Static<typeof ExportListResponse>;

export const CreateImportRequest = Type.Object(
  {
    exportId: Type.Optional(UuidSchema),
    path: Type.Optional(Type.String({ minLength: 1 })),
  },
  objectOptions,
);
export type CreateImportRequest = Static<typeof CreateImportRequest>;

export const ImportResponse = Type.Object(
  {
    id: UuidSchema,
    status: Type.String({ minLength: 1 }),
    startedAt: Iso8601Schema,
  },
  objectOptions,
);
export type ImportResponse = Static<typeof ImportResponse>;

export const CreateBackupRequest = Type.Object({}, objectOptions);
export type CreateBackupRequest = Static<typeof CreateBackupRequest>;

export const BackupResponse = Type.Object(
  {
    id: UuidSchema,
    path: Type.String({ minLength: 1 }),
    sizeBytes: Type.Integer({ minimum: 0 }),
    sha256: Type.String({ pattern: '^[a-f0-9]{64}$' }),
    createdAt: Iso8601Schema,
  },
  objectOptions,
);
export type BackupResponse = Static<typeof BackupResponse>;

const BackupListItemSchema = Type.Object(
  {
    id: UuidSchema,
    path: Type.String({ minLength: 1 }),
    sizeBytes: Type.Integer({ minimum: 0 }),
    sha256: Type.String({ pattern: '^[a-f0-9]{64}$' }),
    createdAt: Iso8601Schema,
  },
  objectOptions,
);

export const BackupListResponse = CursorPage(BackupListItemSchema);
export type BackupListResponse = Static<typeof BackupListResponse>;

const ChatKindSchema = Type.Union(CHAT_KINDS.map((value) => Type.Literal(value)));

export const CreateChatRequest = Type.Object(
  {
    chatKind: ChatKindSchema,
    subjectRef: Type.Optional(Type.String({ minLength: 1 })),
  },
  objectOptions,
);
export type CreateChatRequest = Static<typeof CreateChatRequest>;

export const ChatSessionResponse = Type.Object(
  {
    id: UuidSchema,
    chatKind: ChatKindSchema,
    subjectRef: Type.Optional(Type.String({ minLength: 1 })),
    cursorChatId: Type.Optional(Type.String({ minLength: 1 })),
    createdAt: Iso8601Schema,
  },
  objectOptions,
);
export type ChatSessionResponse = Static<typeof ChatSessionResponse>;

export const ChatParams = Type.Object({ id: UuidSchema }, objectOptions);
export type ChatParams = Static<typeof ChatParams>;

export const CreateChatTurnRequest = Type.Object(
  {
    message: Type.String({ minLength: 1 }),
  },
  objectOptions,
);
export type CreateChatTurnRequest = Static<typeof CreateChatTurnRequest>;

export const RecordMcpCallRequest = Type.Object(
  {
    runId: Type.Optional(UuidSchema),
    sessionId: Type.Optional(Type.Union([UuidSchema, Type.Null()])),
    server: Type.String({ minLength: 1 }),
    tool: Type.String({ minLength: 1 }),
    args: Type.Record(Type.String(), Type.Unknown()),
    resultHash: Sha256RefSchema,
    at: Iso8601Schema,
  },
  objectOptions,
);
export type RecordMcpCallRequest = Static<typeof RecordMcpCallRequest>;

export const McpCallResponse = Type.Object(
  {
    id: UuidSchema,
    sessionId: Type.Optional(Type.Union([UuidSchema, Type.Null()])),
    server: Type.String({ minLength: 1 }),
    tool: Type.String({ minLength: 1 }),
    resultHash: Sha256RefSchema,
    recordedAt: Iso8601Schema,
  },
  objectOptions,
);
export type McpCallResponse = Static<typeof McpCallResponse>;

export const InvokeMcpToolRequest = Type.Object(
  {
    tool: Type.String({ minLength: 1 }),
    arguments: Type.Record(Type.String(), Type.Unknown()),
    sessionId: Type.Optional(UuidSchema),
    runId: Type.Optional(UuidSchema),
    stepId: Type.Optional(UuidSchema),
  },
  objectOptions,
);
export type InvokeMcpToolRequest = Static<typeof InvokeMcpToolRequest>;

export const InvokeMcpToolResponse = Type.Object(
  {
    result: Type.Unknown(),
    truncated: Type.Optional(Type.Boolean()),
  },
  objectOptions,
);
export type InvokeMcpToolResponse = Static<typeof InvokeMcpToolResponse>;

export const MCP_TOOL_NAMES = [
  'check_coverage',
  'search',
  'get_unit',
  'get_evidence',
  'get_project_hub',
  'trace_decision',
] as const;
export type McpToolName = (typeof MCP_TOOL_NAMES)[number];

/** Evidence lookups one step (or one owner session) may make. */
export const MCP_EVIDENCE_CALLS_PER_STEP = 5 as const;

/** Default chosen: cap JSON tool results so a single lookup cannot flood the agent context. */
export const MAX_RESULT_BYTES = 512_000 as const;

export const McpCitation = Type.Object(
  {
    unitKey: Type.String(),
    rev: Type.Integer({ minimum: 1 }),
    brain: Type.String(),
    locator: Type.Optional(Type.String()),
  },
  objectOptions,
);
export type McpCitation = Static<typeof McpCitation>;

const McpQuery = Type.String({ minLength: 1, maxLength: 500 });
const McpKey = Type.String({ minLength: 1, maxLength: 500 });
const McpCitations = Type.Array(McpCitation);

export const CheckCoverageInput = Type.Object(
  { query: McpQuery, projectSlug: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })) },
  objectOptions,
);
export type CheckCoverageInput = Static<typeof CheckCoverageInput>;

export const SearchInput = Type.Object(
  {
    query: McpQuery,
    filters: Type.Optional(
      Type.Object(
        {
          flavour: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
          scope: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
          brain: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
          asOf: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
        },
        objectOptions,
      ),
    ),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
  },
  objectOptions,
);
export type SearchInput = Static<typeof SearchInput>;

export const GetUnitInput = Type.Object(
  { key: McpKey, rev: Type.Optional(Type.Integer({ minimum: 1 })) },
  objectOptions,
);
export type GetUnitInput = Static<typeof GetUnitInput>;

export const GetEvidenceInput = Type.Object({ unitKey: McpKey }, objectOptions);
export type GetEvidenceInput = Static<typeof GetEvidenceInput>;

export const GetProjectHubInput = Type.Object(
  { projectSlug: Type.String({ minLength: 1, maxLength: 200 }) },
  objectOptions,
);
export type GetProjectHubInput = Static<typeof GetProjectHubInput>;

export const TraceDecisionInput = Type.Object(
  {
    key: McpKey,
    direction: Type.Union([Type.Literal('upstream'), Type.Literal('downstream')]),
  },
  objectOptions,
);
export type TraceDecisionInput = Static<typeof TraceDecisionInput>;

export const CheckCoverageOutput = Type.Object(
  {
    coverage: Type.Number({ minimum: 0, maximum: 1 }),
    missingConcepts: Type.Array(Type.String()),
    openQuestions: Type.Array(Type.String()),
    citations: McpCitations,
  },
  objectOptions,
);
export type CheckCoverageOutput = Static<typeof CheckCoverageOutput>;

export const SearchOutput = Type.Object(
  {
    items: Type.Array(
      Type.Object(
        {
          unitKey: Type.String(),
          rev: Type.Integer({ minimum: 1 }),
          score: Type.Number(),
          brain: Type.String(),
          tier: Type.String(),
        },
        objectOptions,
      ),
    ),
    truncated: Type.Boolean(),
    withheld: Type.Integer({ minimum: 0 }),
    citations: McpCitations,
  },
  objectOptions,
);
export type SearchOutput = Static<typeof SearchOutput>;

export const GetUnitOutput = Type.Object(
  {
    block: Type.String(),
    tier: Type.String(),
    provenance: Type.Array(Type.String()),
    citations: McpCitations,
  },
  objectOptions,
);
export type GetUnitOutput = Static<typeof GetUnitOutput>;

export const McpEvidenceSpan = Type.Object(
  {
    sourceId: Type.String(),
    locator: Type.String(),
    quote: Type.String(),
    quoteHash: Sha256RefSchema,
  },
  objectOptions,
);
export type McpEvidenceSpan = Static<typeof McpEvidenceSpan>;

export const GetEvidenceOutput = Type.Object(
  {
    spans: Type.Array(McpEvidenceSpan),
    budgetRemaining: Type.Integer({ minimum: 0 }),
    truncated: Type.Boolean(),
    withheld: Type.Integer({ minimum: 0 }),
    citations: McpCitations,
  },
  objectOptions,
);
export type GetEvidenceOutput = Static<typeof GetEvidenceOutput>;

export const GetProjectHubOutput = Type.Object(
  {
    summary: Type.String(),
    activeItems: Type.Array(Type.String()),
    mountedBooks: Type.Array(Type.String()),
    handoff: Type.String(),
    citations: McpCitations,
  },
  objectOptions,
);
export type GetProjectHubOutput = Static<typeof GetProjectHubOutput>;

const McpDecisionNode = Type.Object(
  { unitKey: Type.String(), rev: Type.Integer({ minimum: 1 }), summary: Type.String() },
  objectOptions,
);

export const TraceDecisionOutput = Type.Object(
  {
    chain: Type.Array(McpDecisionNode),
    blastRadius: Type.Array(Type.String()),
    precedents: Type.Array(McpDecisionNode, { maxItems: 5 }),
    citations: McpCitations,
  },
  objectOptions,
);
export type TraceDecisionOutput = Static<typeof TraceDecisionOutput>;

export const MCP_TOOL_INPUT_SCHEMAS = {
  check_coverage: CheckCoverageInput,
  search: SearchInput,
  get_unit: GetUnitInput,
  get_evidence: GetEvidenceInput,
  get_project_hub: GetProjectHubInput,
  trace_decision: TraceDecisionInput,
} as const satisfies Record<McpToolName, TSchema>;

export const MCP_TOOL_OUTPUT_SCHEMAS = {
  check_coverage: CheckCoverageOutput,
  search: SearchOutput,
  get_unit: GetUnitOutput,
  get_evidence: GetEvidenceOutput,
  get_project_hub: GetProjectHubOutput,
  trace_decision: TraceDecisionOutput,
} as const satisfies Record<McpToolName, TSchema>;

export const PLATFORM_ROUTES = [
  {
    method: 'GET',
    path: '/events',
    query: EventStreamQuery,
    response: EventEnvelope,
    sse: true,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/audit',
    query: ListAuditQuery,
    response: AuditListResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/approvals',
    body: CreateApprovalRequest,
    response: ApprovalResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/approvals/{id}',
    params: ApprovalParams,
    response: ApprovalResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/toggles',
    response: TogglesResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/settings',
    response: SettingsResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'PUT',
    path: '/settings',
    body: UpdateSettingsRequest,
    response: SettingsResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/workspaces',
    response: WorkspacesResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/models',
    response: ModelsResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/models/bakeoffs',
    body: CreateBakeoffRequest,
    response: BakeoffResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/outbox',
    body: CreateOutboxMessageRequest,
    response: OutboxMessageResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/outbox',
    query: PageQuerySchema,
    response: OutboxListResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/outbox/{id}/approve',
    params: OutboxMessageParams,
    body: ApproveOutboxMessageRequest,
    response: OutboxMessageResponse,
    approvalAction: 'slack.post',
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/outbox/{id}/send',
    params: OutboxMessageParams,
    body: SendOutboxMessageRequest,
    response: SendOutboxMessageResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/sql/questions',
    body: CreateSqlQuestionRequest,
    response: SqlQueryResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/sql/{id}',
    params: SqlQueryParams,
    response: SqlQueryResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/sql/{id}/execute',
    params: SqlQueryParams,
    body: ExecuteSqlRequest,
    response: SqlResultResponse,
    approvalAction: 'sql.execute',
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/ecosystem/scans',
    body: CreateEcosystemScanRequest,
    response: EcosystemScanResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/ecosystem/scans/{id}',
    params: EcosystemScanParams,
    response: EcosystemScanResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/ecosystem/decisions',
    body: RecordEcosystemDecisionsRequest,
    response: EcosystemScanResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/ecosystem/apply',
    body: ApplyEcosystemRequest,
    response: EcosystemApplyResponse,
    approvalAction: 'ecosystem.apply',
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/ecosystem/restore',
    body: RestoreEcosystemRequest,
    response: EcosystemApplyResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/exports',
    body: CreateExportRequest,
    response: ExportResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/exports',
    query: PageQuerySchema,
    response: ExportListResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/imports',
    body: CreateImportRequest,
    response: ImportResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/backups',
    body: CreateBackupRequest,
    response: BackupResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/backups',
    query: PageQuerySchema,
    response: BackupListResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/chats',
    body: CreateChatRequest,
    response: ChatSessionResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/chats/{id}',
    params: ChatParams,
    response: ChatSessionResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/chats/{id}/turns',
    params: ChatParams,
    body: CreateChatTurnRequest,
    response: AgentEvent,
    sse: true,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/mcp-calls',
    body: InvokeMcpToolRequest,
    response: InvokeMcpToolResponse,
    errors: ProblemDetailsSchema,
  },
] as const satisfies readonly ApiRoute[];
