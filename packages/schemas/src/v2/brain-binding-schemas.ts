// SPDX-License-Identifier: Apache-2.0
// Brain keys, mount and binding access modes, routing envelope and project brain bindings.

import { Type, type Static } from '@sinclair/typebox';

import { ClassificationSchema, Sha256RefSchema } from '../common';

const objectOptions = { additionalProperties: false as const };

export const BRAIN_MOUNT_KINDS = ['personal', 'team', 'company'] as const;
export type BrainMountKind = (typeof BRAIN_MOUNT_KINDS)[number];
export const BrainMountKindSchema = Type.Union(BRAIN_MOUNT_KINDS.map((v) => Type.Literal(v)));

export const BrainKeySchema = Type.String({
  pattern: '^(personal|team:[a-z0-9][a-z0-9-]{0,62}|company:[a-z0-9][a-z0-9-]{0,62})$',
});
export type BrainKey = Static<typeof BrainKeySchema>;

export const MOUNT_ACCESS_MODES = ['read_write', 'read_only_archive'] as const;
export type MountAccessMode = (typeof MOUNT_ACCESS_MODES)[number];
export const MountAccessModeSchema = Type.Union(MOUNT_ACCESS_MODES.map((v) => Type.Literal(v)));

export const BINDING_ACCESS_MODES = ['read_only', 'read_write'] as const;
export type BindingAccess = (typeof BINDING_ACCESS_MODES)[number];
export const BindingAccessSchema = Type.Union(BINDING_ACCESS_MODES.map((v) => Type.Literal(v)));

export const TEAM_ROUTING_MODES = [
  'personal_only',
  'single_team',
  'multi_team',
  'sidecar_isolated',
] as const;
export type TeamRoutingMode = (typeof TEAM_ROUTING_MODES)[number];
export const TeamRoutingModeSchema = Type.Union(TEAM_ROUTING_MODES.map((v) => Type.Literal(v)));

export const ScopeFilterSchema = Type.Object(
  {
    repos: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
    paths: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
    domains: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
    sharedFanout: Type.Optional(Type.Boolean()),
  },
  objectOptions,
);
export type ScopeFilter = Static<typeof ScopeFilterSchema>;

export const ProjectBrainBindingSchema = Type.Object(
  {
    projectId: Type.String({ minLength: 1 }),
    brainKey: BrainKeySchema,
    access: BindingAccessSchema,
    order: Type.Integer({ minimum: 0 }),
    scopeFilter: ScopeFilterSchema,
  },
  objectOptions,
);
export type ProjectBrainBinding = Static<typeof ProjectBrainBindingSchema>;

export const ProjectBrainRoutingEnvelopeSchema = Type.Object(
  {
    projectId: Type.String({ minLength: 1 }),
    mode: TeamRoutingModeSchema,
    allowedReadScopes: Type.Array(BrainKeySchema),
    targetTeamBrains: Type.Array(BrainKeySchema),
    personalWriteEnabled: Type.Boolean(),
    classificationCeiling: ClassificationSchema,
    sidecarAirgap: Type.Boolean(),
    bindingsHash: Sha256RefSchema,
  },
  objectOptions,
);
export type ProjectBrainRoutingEnvelope = Static<typeof ProjectBrainRoutingEnvelopeSchema>;
