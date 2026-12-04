// SPDX-License-Identifier: Apache-2.0
// Workspace registry shapes: slug, per-workspace boundaries and the supervisor registry file.

import { Type, type Static } from '@sinclair/typebox';

import { Iso8601Schema } from '../common';

const objectOptions = { additionalProperties: false as const };

/** Lower-case letters, digits and dashes; 2 to 31 characters; never starts with a dash. */
export const WORKSPACE_SLUG_PATTERN = '^[a-z0-9][a-z0-9-]{1,30}$' as const;

export const WorkspaceSlugSchema = Type.String({ pattern: WORKSPACE_SLUG_PATTERN });
export type WorkspaceSlug = Static<typeof WorkspaceSlugSchema>;

export const WORKSPACE_STATES = ['active', 'hibernated', 'archived'] as const;
export type WorkspaceState = (typeof WORKSPACE_STATES)[number];
export const WorkspaceStateSchema = Type.Union(
  WORKSPACE_STATES.map((value) => Type.Literal(value)),
);

/** Git identity pinned for a workspace so commits never carry another workspace's identity. */
export const WorkspaceGitIdentitySchema = Type.Object(
  {
    email: Type.String({ minLength: 3, maxLength: 254 }),
    sshKeyPath: Type.Optional(Type.String({ minLength: 1 })),
  },
  objectOptions,
);
export type WorkspaceGitIdentity = Static<typeof WorkspaceGitIdentitySchema>;

export const WorkspaceRegistryEntrySchema = Type.Object(
  {
    slug: WorkspaceSlugSchema,
    displayName: Type.String({ minLength: 1, maxLength: 80 }),
    root: Type.String({ minLength: 1 }),
    databaseName: Type.String({ minLength: 1 }),
    keychainPrefix: Type.String({ minLength: 1 }),
    gitIdentity: Type.Optional(WorkspaceGitIdentitySchema),
    repoRealpaths: Type.Array(Type.String({ minLength: 1 })),
    state: WorkspaceStateSchema,
    createdAt: Iso8601Schema,
  },
  objectOptions,
);
export type WorkspaceRegistryEntry = Static<typeof WorkspaceRegistryEntrySchema>;

export const WorkspaceRegistrySchema = Type.Object(
  {
    version: Type.Literal(1),
    defaultSlug: Type.Union([WorkspaceSlugSchema, Type.Null()]),
    workspaces: Type.Array(WorkspaceRegistryEntrySchema),
  },
  objectOptions,
);
export type WorkspaceRegistry = Static<typeof WorkspaceRegistrySchema>;
