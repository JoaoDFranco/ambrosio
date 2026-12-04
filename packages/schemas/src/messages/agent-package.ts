// SPDX-License-Identifier: Apache-2.0
// Agent package manifest: identity, pinned source and optional knowledge bag for an installable agent.

import { Type, type Static } from '@sinclair/typebox';

import {
  BagLayerSchema,
  CursorUsageSchema,
  GitShaSchema,
  SemVerRangeSchema,
  SemVerSchema,
  Sha256RefSchema,
} from '../common';

const objectOptions = { additionalProperties: false as const };

const GitPackageSourceSchema = Type.Object(
  {
    kind: Type.Literal('git'),
    url: Type.String({ minLength: 1 }),
    commit: GitShaSchema,
  },
  objectOptions,
);

const LocalCataloguePackageSourceSchema = Type.Object(
  {
    kind: Type.Union([Type.Literal('local'), Type.Literal('catalogue')]),
    url: Type.Optional(Type.String()),
    commit: Type.Optional(GitShaSchema),
  },
  objectOptions,
);

export const AgentPackageSourceSchema = Type.Union([
  GitPackageSourceSchema,
  LocalCataloguePackageSourceSchema,
]);
export type AgentPackageSource = Static<typeof AgentPackageSourceSchema>;

export const AgentPermissions = Type.Object(
  {
    shell: Type.Array(Type.String()),
    mcp: Type.Array(Type.String()),
    network: Type.Boolean(),
    scripts: Type.Array(Type.String()),
  },
  objectOptions,
);
export type AgentPermissions = Static<typeof AgentPermissions>;

export const AgentCard = Type.Object(
  {
    whenToUse: Type.Array(Type.String()),
    notFor: Type.Array(Type.String()),
    inputs: Type.Array(Type.String()),
    outputs: Type.Array(Type.String()),
    typicalCost: Type.Object(
      {
        minutes: Type.Integer({ minimum: 0 }),
        cursorUsage: CursorUsageSchema,
      },
      objectOptions,
    ),
  },
  objectOptions,
);
export type AgentCard = Static<typeof AgentCard>;

const agentPackageSpec = {
  blueprint: Type.String({ minLength: 1 }),
  card: AgentCard,
  permissions: AgentPermissions,
  knowledgeBag: Type.Object(
    {
      required: Type.Literal(false),
      starter: Type.Optional(Type.String()),
      layers: Type.Array(BagLayerSchema),
      tokenBudget: Type.Integer({ minimum: 1 }),
    },
    objectOptions,
  ),
  compat: Type.Object(
    {
      ambrosio: SemVerRangeSchema,
    },
    objectOptions,
  ),
};

const agentPackageCore = {
  apiVersion: Type.Literal('ambrosio/v1'),
  kind: Type.Literal('AgentPackage'),
  spec: Type.Object(agentPackageSpec, objectOptions),
};

export const AgentPackageSourceManifest = Type.Object(
  {
    ...agentPackageCore,
    metadata: Type.Object(
      {
        key: Type.String({ minLength: 1 }),
        version: SemVerSchema,
        description: Type.String(),
        license: Type.String(),
        source: Type.Optional(AgentPackageSourceSchema),
        contentHash: Type.Optional(Sha256RefSchema),
      },
      objectOptions,
    ),
  },
  objectOptions,
);
export type AgentPackageSourceManifest = Static<typeof AgentPackageSourceManifest>;

export const AgentPackageManifest = Type.Object(
  {
    ...agentPackageCore,
    metadata: Type.Object(
      {
        key: Type.String({ minLength: 1 }),
        version: SemVerSchema,
        description: Type.String(),
        license: Type.String(),
        source: AgentPackageSourceSchema,
        contentHash: Sha256RefSchema,
      },
      objectOptions,
    ),
  },
  objectOptions,
);
export type AgentPackageManifest = Static<typeof AgentPackageManifest>;
