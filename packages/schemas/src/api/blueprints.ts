// SPDX-License-Identifier: Apache-2.0
// Blueprint registry, agent packages, catalogues and knowledge bag API DTOs.

import { Type, type Static, type TSchema } from '@sinclair/typebox';

import {
  CursorPage,
  Iso8601Schema,
  NamespacedKeySchema,
  PageQuerySchema,
  ProblemDetailsSchema,
  RepoNameSchema,
  SemVerSchema,
  Sha256RefSchema,
  UuidSchema,
} from '../common';
import { AgentPackageManifest } from '../messages/agent-package';
import { BlueprintManifest } from '../messages/blueprint-manifest';
import {
  KnowledgeReference,
  REFERENCE_KINDS,
  REFERENCE_SOURCE_KINDS,
  REFERENCE_STATUSES,
  ReferencePointer,
} from '../messages/knowledge-reference';
import type { ApiRoute } from './session';

const objectOptions = { additionalProperties: false as const };

const BlueprintSummarySchema = Type.Object(
  {
    key: NamespacedKeySchema,
    version: SemVerSchema,
    title: Type.String({ minLength: 1 }),
    lane: Type.String({ minLength: 1 }),
  },
  objectOptions,
);

export const BlueprintListResponse = CursorPage(BlueprintSummarySchema);
export type BlueprintListResponse = Static<typeof BlueprintListResponse>;

export const BlueprintKeyParams = Type.Object({ key: NamespacedKeySchema }, objectOptions);
export type BlueprintKeyParams = Static<typeof BlueprintKeyParams>;

export const EffectiveBlueprintQuery = Type.Object(
  {
    repo: RepoNameSchema,
  },
  objectOptions,
);
export type EffectiveBlueprintQuery = Static<typeof EffectiveBlueprintQuery>;

const BlueprintProvenanceEntrySchema = Type.Object(
  {
    layer: Type.Union([
      Type.Literal('core'),
      Type.Literal('org'),
      Type.Literal('team'),
      Type.Literal('repo'),
      Type.Literal('personal'),
    ]),
    key: NamespacedKeySchema,
    version: SemVerSchema,
    hash: Sha256RefSchema,
  },
  objectOptions,
);

export const EffectiveBlueprintResponse = Type.Object(
  {
    manifest: BlueprintManifest,
    provenance: Type.Array(BlueprintProvenanceEntrySchema),
  },
  objectOptions,
);
export type EffectiveBlueprintResponse = Static<typeof EffectiveBlueprintResponse>;

export const COMPILE_TARGETS = [
  'agent-skills',
  'cursor-subagent',
  'run-bundle',
  'cursor-sdk-project',
  'marketplace-plugin',
] as const;
export type CompileTarget = (typeof COMPILE_TARGETS)[number];
export const CompileTargetSchema = Type.Union(COMPILE_TARGETS.map((value) => Type.Literal(value)));

export const CompileBlueprintQuery = Type.Object(
  {
    target: CompileTargetSchema,
  },
  objectOptions,
);
export type CompileBlueprintQuery = Static<typeof CompileBlueprintQuery>;

const CompiledFileSchema = Type.Object(
  {
    path: Type.String({ minLength: 1 }),
    content: Type.String(),
    sha256: Sha256RefSchema,
  },
  objectOptions,
);

export const CompiledArtifactResponse = Type.Object(
  {
    files: Type.Array(CompiledFileSchema),
    contentHash: Sha256RefSchema,
  },
  objectOptions,
);
export type CompiledArtifactResponse = Static<typeof CompiledArtifactResponse>;

export const RunBlueprintEvalsRequest = Type.Object({}, objectOptions);
export type RunBlueprintEvalsRequest = Static<typeof RunBlueprintEvalsRequest>;

export const EvalRunResponse = Type.Object(
  {
    id: UuidSchema,
    blueprintKey: NamespacedKeySchema,
    status: Type.String({ minLength: 1 }),
    startedAt: Iso8601Schema,
  },
  objectOptions,
);
export type EvalRunResponse = Static<typeof EvalRunResponse>;

const AgentSummarySchema = Type.Object(
  {
    key: NamespacedKeySchema,
    version: SemVerSchema,
    description: Type.String(),
    trust: Type.String({ minLength: 1 }),
  },
  objectOptions,
);

export const AgentListResponse = CursorPage(AgentSummarySchema);
export type AgentListResponse = Static<typeof AgentListResponse>;

export const AgentKeyParams = Type.Object({ key: NamespacedKeySchema }, objectOptions);
export type AgentKeyParams = Static<typeof AgentKeyParams>;

const PermissionDiffSchema = Type.Object(
  {
    requested: Type.Array(Type.String()),
    granted: Type.Array(Type.String()),
    denied: Type.Array(Type.String()),
  },
  objectOptions,
);

export const AgentResponse = Type.Object(
  {
    manifest: AgentPackageManifest,
    trust: Type.String({ minLength: 1 }),
    pinned: Type.Boolean(),
    permissionDiff: Type.Optional(PermissionDiffSchema),
    trustedVersion: Type.Optional(Type.Union([SemVerSchema, Type.Null()])),
    flavourOverlay: Type.Optional(Type.String()),
    update: Type.Optional(
      Type.Object({ version: SemVerSchema, diff: Type.String() }, objectOptions),
    ),
  },
  objectOptions,
);
export type AgentResponse = Static<typeof AgentResponse>;

const ImportAgentFolderSourceSchema = Type.Object(
  {
    kind: Type.Literal('folder'),
    path: Type.String({ minLength: 1 }),
  },
  objectOptions,
);

const ImportAgentArchiveSourceSchema = Type.Object(
  {
    kind: Type.Literal('archive'),
    path: Type.String({ minLength: 1 }),
    sha256: Sha256RefSchema,
  },
  objectOptions,
);

const ImportAgentGitCommitSchema = Type.String({ pattern: '^[0-9a-f]{40}$' });

const ImportAgentGitSourceSchema = Type.Object(
  {
    kind: Type.Literal('git'),
    url: Type.String({ minLength: 1 }),
    commit: ImportAgentGitCommitSchema,
  },
  objectOptions,
);

const ImportAgentCatalogueSourceSchema = Type.Object(
  {
    kind: Type.Literal('catalogue'),
    catalogueId: UuidSchema,
    key: NamespacedKeySchema,
    version: SemVerSchema,
  },
  objectOptions,
);

export const ImportAgentRequest = Type.Object(
  {
    source: Type.Union([
      ImportAgentFolderSourceSchema,
      ImportAgentArchiveSourceSchema,
      ImportAgentGitSourceSchema,
      ImportAgentCatalogueSourceSchema,
    ]),
  },
  objectOptions,
);
export type ImportAgentRequest = Static<typeof ImportAgentRequest>;

export const AgentImportResponse = Type.Object(
  {
    status: Type.Literal('trial'),
    manifest: AgentPackageManifest,
    permissionDiff: PermissionDiffSchema,
    scripts: Type.Array(Type.String()),
    scriptsTrusted: Type.Literal(false),
  },
  objectOptions,
);
export type AgentImportResponse = Static<typeof AgentImportResponse>;

export const EXPORT_AGENT_MODES = ['skill', 'skill+team', 'skill+public'] as const;
const ExportAgentModeSchema = Type.Union(EXPORT_AGENT_MODES.map((value) => Type.Literal(value)));

export const ExportAgentRequest = Type.Object(
  {
    mode: ExportAgentModeSchema,
  },
  objectOptions,
);
export type ExportAgentRequest = Static<typeof ExportAgentRequest>;

export const AgentExportResponse = Type.Object(
  {
    path: Type.String({ minLength: 1 }),
    contentHash: Sha256RefSchema,
  },
  objectOptions,
);
export type AgentExportResponse = Static<typeof AgentExportResponse>;

export const TrustAgentRequest = Type.Object(
  {
    approvalId: Type.Optional(UuidSchema),
    version: SemVerSchema,
  },
  objectOptions,
);
export type TrustAgentRequest = Static<typeof TrustAgentRequest>;

export const PinAgentRequest = Type.Object(
  {
    version: SemVerSchema,
  },
  objectOptions,
);
export type PinAgentRequest = Static<typeof PinAgentRequest>;

export const ProposeAgentRequest = Type.Object(
  {
    approvalId: Type.Optional(UuidSchema),
    rationale: Type.String({ minLength: 1 }),
  },
  objectOptions,
);
export type ProposeAgentRequest = Static<typeof ProposeAgentRequest>;

export const AgentProposalResponse = Type.Object(
  {
    id: UuidSchema,
    agentKey: NamespacedKeySchema,
    status: Type.String({ minLength: 1 }),
    createdAt: Iso8601Schema,
  },
  objectOptions,
);
export type AgentProposalResponse = Static<typeof AgentProposalResponse>;

export const CATALOGUE_KINDS = ['team', 'public'] as const;
export type CatalogueKind = (typeof CATALOGUE_KINDS)[number];
const CatalogueKindSchema = Type.Union(CATALOGUE_KINDS.map((value) => Type.Literal(value)));

const CatalogueSummarySchema = Type.Object(
  {
    id: UuidSchema,
    name: Type.String({ minLength: 1 }),
    kind: CatalogueKindSchema,
    url: Type.String({ minLength: 1 }),
    updatedAt: Iso8601Schema,
  },
  objectOptions,
);

export const CatalogueListResponse = CursorPage(CatalogueSummarySchema);
export type CatalogueListResponse = Static<typeof CatalogueListResponse>;

export const CreateCatalogueRequest = Type.Object(
  {
    name: Type.String({ minLength: 1 }),
    kind: CatalogueKindSchema,
    url: Type.String({ minLength: 1 }),
  },
  objectOptions,
);
export type CreateCatalogueRequest = Static<typeof CreateCatalogueRequest>;

export const CatalogueResponse = CatalogueSummarySchema;
export type CatalogueResponse = Static<typeof CatalogueResponse>;

export const CatalogueParams = Type.Object({ id: UuidSchema }, objectOptions);
export type CatalogueParams = Static<typeof CatalogueParams>;

export const CatalogueSyncResponse = Type.Object(
  {
    id: UuidSchema,
    syncedAt: Iso8601Schema,
    entries: Type.Integer({ minimum: 0 }),
  },
  objectOptions,
);
export type CatalogueSyncResponse = Static<typeof CatalogueSyncResponse>;

const BagLayerSchema = Type.Union([
  Type.Literal('public'),
  Type.Literal('team'),
  Type.Literal('personal'),
]);

const BagStatusSchema = Type.Union(REFERENCE_STATUSES.map((value) => Type.Literal(value)));

export const AgentBagQuery = Type.Composite(
  [
    PageQuerySchema,
    Type.Object(
      {
        layer: Type.Optional(BagLayerSchema),
        status: Type.Optional(BagStatusSchema),
      },
      objectOptions,
    ),
  ],
  objectOptions,
);
export type AgentBagQuery = Static<typeof AgentBagQuery>;

export const KnowledgeReferenceListResponse = CursorPage(KnowledgeReference);
export type KnowledgeReferenceListResponse = Static<typeof KnowledgeReferenceListResponse>;

const ReferenceKindSchema = Type.Union(REFERENCE_KINDS.map((value) => Type.Literal(value)));

const ReferenceSourceKindSchema = Type.Union(
  REFERENCE_SOURCE_KINDS.map((value) => Type.Literal(value)),
);

const ReferenceAppliesWhenSchema = Type.Object(
  {
    repos: Type.Optional(Type.Array(Type.String())),
    paths: Type.Optional(Type.Array(Type.String())),
    languages: Type.Optional(Type.Array(Type.String())),
    flavours: Type.Optional(Type.Array(Type.String())),
    labels: Type.Optional(Type.Array(Type.String())),
  },
  objectOptions,
);

const CreateReferenceBase = {
  kind: ReferenceKindSchema,
  body: Type.String({ minLength: 1 }),
  pointers: Type.Array(ReferencePointer),
  appliesWhen: ReferenceAppliesWhenSchema,
};

const createReferenceSource = <K extends TSchema>(kind: K) =>
  Type.Object(
    {
      kind,
      review: Type.Optional(Type.String()),
      note: Type.Optional(Type.String()),
    },
    objectOptions,
  );

export const CreateKnowledgeReferenceRequest = Type.Union([
  Type.Object(
    {
      ...CreateReferenceBase,
      layer: Type.Literal('public'),
      source: createReferenceSource(
        Type.Union(
          REFERENCE_SOURCE_KINDS.filter((value) => value !== 'merged_code').map((value) =>
            Type.Literal(value),
          ),
        ),
      ),
    },
    objectOptions,
  ),
  Type.Object(
    {
      ...CreateReferenceBase,
      layer: Type.Union([Type.Literal('team'), Type.Literal('personal')]),
      source: createReferenceSource(ReferenceSourceKindSchema),
    },
    objectOptions,
  ),
]);
export type CreateKnowledgeReferenceRequest = Static<typeof CreateKnowledgeReferenceRequest>;

const DecideReferenceAcceptSchema = Type.Object(
  { decision: Type.Literal('accept') },
  objectOptions,
);
const DecideReferenceRejectSchema = Type.Object(
  {
    decision: Type.Literal('reject'),
    reason: Type.Optional(Type.String()),
  },
  objectOptions,
);

export const DecideReferenceRequest = Type.Union([
  DecideReferenceAcceptSchema,
  DecideReferenceRejectSchema,
]);
export type DecideReferenceRequest = Static<typeof DecideReferenceRequest>;

export const ReferenceParams = Type.Object({ id: UuidSchema }, objectOptions);
export type ReferenceParams = Static<typeof ReferenceParams>;

export const ReferenceHistoryResponse = Type.Object(
  {
    id: UuidSchema,
    events: Type.Array(
      Type.Object(
        {
          at: Iso8601Schema,
          status: BagStatusSchema,
          note: Type.Optional(Type.String()),
        },
        objectOptions,
      ),
    ),
  },
  objectOptions,
);
export type ReferenceHistoryResponse = Static<typeof ReferenceHistoryResponse>;

export const BLUEPRINTS_ROUTES = [
  {
    method: 'GET',
    path: '/blueprints',
    query: PageQuerySchema,
    response: BlueprintListResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/blueprints/{key}/effective',
    params: BlueprintKeyParams,
    query: EffectiveBlueprintQuery,
    response: EffectiveBlueprintResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/blueprints/{key}/compile',
    params: BlueprintKeyParams,
    query: CompileBlueprintQuery,
    response: CompiledArtifactResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/blueprints/{key}/evals/run',
    params: BlueprintKeyParams,
    body: RunBlueprintEvalsRequest,
    response: EvalRunResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/agents',
    query: PageQuerySchema,
    response: AgentListResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/agents/{key}',
    params: AgentKeyParams,
    response: AgentResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/agents/import',
    body: ImportAgentRequest,
    response: AgentImportResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/agents/{key}/export',
    params: AgentKeyParams,
    body: ExportAgentRequest,
    response: AgentExportResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/agents/{key}/trust',
    params: AgentKeyParams,
    body: TrustAgentRequest,
    response: AgentResponse,
    approvalAction: 'agent.trust',
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/agents/{key}/pin',
    params: AgentKeyParams,
    body: PinAgentRequest,
    response: AgentResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/agents/{key}/propose',
    params: AgentKeyParams,
    body: ProposeAgentRequest,
    response: AgentProposalResponse,
    approvalAction: 'catalogue.propose',
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/catalogues',
    query: PageQuerySchema,
    response: CatalogueListResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/catalogues',
    body: CreateCatalogueRequest,
    response: CatalogueResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/catalogues/{id}/sync',
    params: CatalogueParams,
    response: CatalogueSyncResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/agents/{key}/bag',
    params: AgentKeyParams,
    query: AgentBagQuery,
    response: KnowledgeReferenceListResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/agents/{key}/bag/references',
    params: AgentKeyParams,
    body: CreateKnowledgeReferenceRequest,
    response: KnowledgeReference,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/references/{id}/decision',
    params: ReferenceParams,
    body: DecideReferenceRequest,
    response: KnowledgeReference,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/references/{id}/history',
    params: ReferenceParams,
    response: ReferenceHistoryResponse,
    errors: ProblemDetailsSchema,
  },
] as const satisfies readonly ApiRoute[];
