// SPDX-License-Identifier: Apache-2.0
// Project and collaboration shapes: PARA projects, resume packets, roles, ACL rules, intent leases
// and hash-chained ledger entries.

import { Type, type Static, type TSchema } from '@sinclair/typebox';

import { Iso8601Schema } from '../common';
import { TeamRoutingModeSchema } from './brain-binding-schemas';
import { TicketProviderIdSchema } from './ticket-provider-schemas';

const objectOptions = { additionalProperties: false as const };

export const PARA_KINDS = ['project', 'area', 'resource', 'archive'] as const;
export type ParaKind = (typeof PARA_KINDS)[number];
export const ParaKindSchema = Type.Union(PARA_KINDS.map((value) => Type.Literal(value)));

export const PROJECT_TEMPLATES = ['feature', 'study', 'investigation', 'personal', 'ops'] as const;
export type ProjectTemplate = (typeof PROJECT_TEMPLATES)[number];
export const ProjectTemplateSchema = Type.Union(
  PROJECT_TEMPLATES.map((value) => Type.Literal(value)),
);

export const PROJECT_SLUG_PATTERN = '^[a-z0-9][a-z0-9-]{1,62}$';
export const ProjectSlugSchema = Type.String({ pattern: PROJECT_SLUG_PATTERN });

export const ParaProjectSchema = Type.Object(
  {
    id: Type.String({ minLength: 1 }),
    slug: ProjectSlugSchema,
    title: Type.String({ minLength: 1 }),
    paraKind: ParaKindSchema,
    template: ProjectTemplateSchema,
    ticketProvider: TicketProviderIdSchema,
    teamRoutingMode: TeamRoutingModeSchema,
    archivedAt: Type.Union([Iso8601Schema, Type.Null()]),
    focus: Type.Boolean(),
  },
  objectOptions,
);
export type ParaProjectShape = Static<typeof ParaProjectSchema>;

const unavailableSection = Type.Object(
  { state: Type.Literal('unavailable'), reason: Type.String({ minLength: 1 }) },
  objectOptions,
);

function sectionSchema<T extends TSchema>(value: T) {
  return Type.Union([
    Type.Object({ state: Type.Literal('ok'), value }, objectOptions),
    unavailableSection,
  ]);
}

export const WorktreeStateSchema = Type.Object(
  {
    path: Type.String({ minLength: 1 }),
    branch: Type.String({ minLength: 1 }),
    dirtyFiles: Type.Array(Type.String()),
    headSha: Type.String({ minLength: 1 }),
  },
  objectOptions,
);

export const OpenPrStateSchema = Type.Object(
  {
    repoSlug: Type.String({ minLength: 1 }),
    number: Type.Integer({ minimum: 1 }),
    title: Type.String(),
    checks: Type.Union([Type.Literal('passing'), Type.Literal('failing'), Type.Literal('pending')]),
  },
  objectOptions,
);

export const TicketStatusSnapshotSchema = Type.Object(
  {
    pendingOps: Type.Integer({ minimum: 0 }),
    unknownOps: Type.Integer({ minimum: 0 }),
    lastSyncAt: Type.Union([Iso8601Schema, Type.Null()]),
  },
  objectOptions,
);

export const NextStepSpecSchema = Type.Object(
  { text: Type.String({ minLength: 1 }), ref: Type.String({ minLength: 1 }) },
  objectOptions,
);

export const ContextResumePacketSchema = Type.Object(
  {
    projectId: Type.String({ minLength: 1 }),
    breadcrumbNote: Type.Union([
      Type.String({ maxLength: 200, pattern: '^[^\\n\\r]*$' }),
      Type.Null(),
    ]),
    worktreeState: sectionSchema(Type.Array(WorktreeStateSchema)),
    openPrs: sectionSchema(Type.Array(OpenPrStateSchema)),
    pendingTicketOps: sectionSchema(TicketStatusSnapshotSchema),
    pendingProposals: sectionSchema(Type.Integer({ minimum: 0 })),
    pendingContests: sectionSchema(Type.Integer({ minimum: 0 })),
    nextStep: sectionSchema(Type.Union([NextStepSpecSchema, Type.Null()])),
    parkedAt: Iso8601Schema,
  },
  objectOptions,
);
export type ContextResumePacketShape = Static<typeof ContextResumePacketSchema>;

export const COLLAB_ROLES = ['owner', 'maintainer', 'contributor', 'reviewer', 'reader'] as const;
export type CollabRole = (typeof COLLAB_ROLES)[number];
export const CollabRoleSchema = Type.Union(COLLAB_ROLES.map((value) => Type.Literal(value)));

export const ACL_PERMISSIONS = ['read', 'write', 'invoke_agent', 'admin'] as const;
export type AclPermission = (typeof ACL_PERMISSIONS)[number];
export const AclPermissionSchema = Type.Union(ACL_PERMISSIONS.map((value) => Type.Literal(value)));

export const RESOURCE_KINDS = ['path', 'artifact_kind', 'sensitivity_tag', 'room_channel'] as const;
export type ResourceKind = (typeof RESOURCE_KINDS)[number];
export const ResourceKindSchema = Type.Union(RESOURCE_KINDS.map((value) => Type.Literal(value)));

export const AclRuleSchema = Type.Object(
  {
    principal: Type.String({
      pattern: '^(role:(owner|maintainer|contributor|reviewer|reader)|user:.+)$',
    }),
    effect: Type.Union([Type.Literal('allow'), Type.Literal('deny')]),
    resourceKind: ResourceKindSchema,
    pattern: Type.String({ minLength: 1 }),
    permissions: Type.Array(AclPermissionSchema, { minItems: 1 }),
  },
  objectOptions,
);
export type AclRuleShape = Static<typeof AclRuleSchema>;

export const IntentLeaseSchema = Type.Object(
  {
    id: Type.String({ minLength: 1 }),
    projectId: Type.String({ minLength: 1 }),
    memberId: Type.String({ minLength: 1 }),
    repoSlug: Type.String({ minLength: 1 }),
    fileGlobs: Type.Array(Type.String({ minLength: 1 })),
    astSymbols: Type.Array(Type.String({ minLength: 1 })),
    dbTables: Type.Array(Type.String({ minLength: 1 })),
    acquiredAt: Iso8601Schema,
    expiresAt: Iso8601Schema,
  },
  objectOptions,
);
export type IntentLeaseShape = Static<typeof IntentLeaseSchema>;

export const LEDGER_ENTRY_KINDS = [
  'shared_edit',
  'agent_run',
  'spec_signoff',
  'acl_update',
  'member_change',
] as const;
export type LedgerEntryKind = (typeof LEDGER_ENTRY_KINDS)[number];

export const LedgerEntrySchema = Type.Object(
  {
    seq: Type.Integer({ minimum: 1 }),
    projectId: Type.String({ minLength: 1 }),
    kind: Type.Union(LEDGER_ENTRY_KINDS.map((value) => Type.Literal(value))),
    humanSponsorId: Type.String({ minLength: 1 }),
    agentPackageKey: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
    payload: Type.Unknown(),
    at: Iso8601Schema,
    prevEntryHash: Type.String({ pattern: '^[0-9a-f]{64}$' }),
    entryHash: Type.String({ pattern: '^[0-9a-f]{64}$' }),
  },
  objectOptions,
);
export type LedgerEntryShape = Static<typeof LedgerEntrySchema>;
