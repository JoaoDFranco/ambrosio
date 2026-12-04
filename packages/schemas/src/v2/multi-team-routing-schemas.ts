// SPDX-License-Identifier: Apache-2.0
// Multi-team routing contracts: federated brain mounts, project bindings, the routing envelope,
// the admission verdict and the transfer-book bundle.

import { Type, type Static } from '@sinclair/typebox';

import { ClassificationSchema, Iso8601Schema, Sha256RefSchema, UuidSchema } from '../common';
import { MOUNT_ACCESS_MODES, TeamRoutingModeSchema } from './brain-binding-schemas';

const objectOptions = { additionalProperties: false as const };

const BRAIN_SCOPE_PATTERN =
  '^(personal|team:[a-z0-9][a-z0-9-]{1,30}|company:[a-z0-9][a-z0-9-]{1,30})$';

export const BrainScopeSchema = Type.String({ pattern: BRAIN_SCOPE_PATTERN });
export type BrainScopeValue = Static<typeof BrainScopeSchema>;

export const FederatedBrainMountSchema = Type.Object(
  {
    brainId: BrainScopeSchema,
    accessMode: Type.Union(MOUNT_ACCESS_MODES.map((v) => Type.Literal(v))),
    classificationCeiling: ClassificationSchema,
    mountedAt: Iso8601Schema,
  },
  objectOptions,
);
export type FederatedBrainMount = Static<typeof FederatedBrainMountSchema>;

export const BINDING_ROLES = ['write_team', 'shared_fanout', 'read_only'] as const;
export type BindingRole = (typeof BINDING_ROLES)[number];
export const BindingRoleSchema = Type.Union(BINDING_ROLES.map((v) => Type.Literal(v)));

export const RoutingScopeFilterSchema = Type.Object(
  {
    repoFilter: Type.Array(Type.String({ minLength: 1 })),
    pathGlobs: Type.Array(Type.String({ minLength: 1 })),
    domainPrefixes: Type.Array(Type.String({ minLength: 1 })),
    catalogFilter: Type.Array(Type.String({ minLength: 1 })),
  },
  objectOptions,
);
export type RoutingScopeFilter = Static<typeof RoutingScopeFilterSchema>;

export const RoutedProjectBrainBindingSchema = Type.Object(
  {
    projectId: Type.String({ minLength: 1 }),
    brainId: BrainScopeSchema,
    bindingRole: BindingRoleSchema,
    bindingOrder: Type.Integer({ minimum: 0 }),
    scopeFilter: RoutingScopeFilterSchema,
  },
  objectOptions,
);
export type RoutedProjectBrainBinding = Static<typeof RoutedProjectBrainBindingSchema>;

export const RoutingTargetSchema = Type.Object(
  {
    brainId: BrainScopeSchema,
    bindingRole: BindingRoleSchema,
    repoFilter: Type.Array(Type.String({ minLength: 1 })),
    pathGlobs: Type.Array(Type.String({ minLength: 1 })),
    domainPrefixes: Type.Array(Type.String({ minLength: 1 })),
    catalogFilter: Type.Array(Type.String({ minLength: 1 })),
  },
  objectOptions,
);
export type RoutingTarget = Static<typeof RoutingTargetSchema>;

export const RoutedProjectBrainEnvelopeSchema = Type.Object(
  {
    projectId: Type.String({ minLength: 1 }),
    projectSlug: Type.String({ minLength: 1 }),
    teamRoutingMode: TeamRoutingModeSchema,
    allowedReadScopes: Type.Array(BrainScopeSchema),
    readOnlyArchiveScopes: Type.Array(BrainScopeSchema),
    personalWriteEnabled: Type.Boolean(),
    targetTeamBrains: Type.Array(RoutingTargetSchema),
    classificationCeiling: ClassificationSchema,
    sidecarAirgap: Type.Boolean(),
    envelopeHash: Sha256RefSchema,
  },
  objectOptions,
);
export type RoutedProjectBrainEnvelope = Static<typeof RoutedProjectBrainEnvelopeSchema>;

export const ADMISSION_STAGE0_VERDICTS = ['pass', 'rejected_firewall'] as const;
export type AdmissionStage0Verdict = (typeof ADMISSION_STAGE0_VERDICTS)[number];

export const AdmissionVerdictSchema = Type.Object(
  {
    candidateSha256: Sha256RefSchema,
    stage0Verdict: Type.Union(ADMISSION_STAGE0_VERDICTS.map((v) => Type.Literal(v))),
    stage0Category: Type.Optional(Type.String({ minLength: 1 })),
    contentCategory: Type.String({ minLength: 1 }),
    scorePersonal: Type.Number({ minimum: 0, maximum: 1 }),
    scoresTeam: Type.Record(
      BrainScopeSchema,
      Type.Number({ minimum: 0, maximum: 1 }),
      objectOptions,
    ),
    admittedPersonal: Type.Boolean(),
    admittedTeams: Type.Array(BrainScopeSchema),
  },
  objectOptions,
);
export type AdmissionVerdict = Static<typeof AdmissionVerdictSchema>;

export const TRANSFER_MODES = ['team_to_personal_onboarding', 'team_to_team_inject'] as const;
export type TransferMode = (typeof TRANSFER_MODES)[number];
export const TransferModeSchema = Type.Union(TRANSFER_MODES.map((v) => Type.Literal(v)));

export const TransferBookBundleSchema = Type.Object(
  {
    transferId: UuidSchema,
    sourceBrainId: BrainScopeSchema,
    targetBrainId: BrainScopeSchema,
    transferMode: TransferModeSchema,
    topicQuery: Type.String({ minLength: 1 }),
    bookSlug: Type.String({ pattern: '^[a-z0-9]+(-[a-z0-9]+)*$' }),
    reviewedBookAstSha256: Sha256RefSchema,
    chapters: Type.Array(Type.String({ minLength: 1 })),
    citedUnitRevs: Type.Array(Type.String({ minLength: 1 })),
    selectedForInjection: Type.Array(Type.String({ minLength: 1 })),
    generateOnboardingFsrsCards: Type.Boolean(),
  },
  objectOptions,
);
export type TransferBookBundle = Static<typeof TransferBookBundleSchema>;
