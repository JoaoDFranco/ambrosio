// SPDX-License-Identifier: Apache-2.0
// Ecosystem manifest entry. No field may hold secret values.

import { Type, type Static } from '@sinclair/typebox';

import { IsoDateSchema } from '../common';

const objectOptions = { additionalProperties: false as const };

export const ECOSYSTEM_ITEM_KINDS = [
  'skill',
  'rule',
  'agent',
  'hook',
  'mcp-server',
  'guidance',
  'command',
  'plugin',
  'extension',
  'settings',
  'env-name',
] as const;
export type EcosystemItemKind = (typeof ECOSYSTEM_ITEM_KINDS)[number];
const EcosystemItemKindSchema = Type.Union(
  ECOSYSTEM_ITEM_KINDS.map((value) => Type.Literal(value)),
);

export const ECOSYSTEM_TOOLS = ['cursor', 'claude-code', 'codex', 'gemini', 'other'] as const;
export type EcosystemTool = (typeof ECOSYSTEM_TOOLS)[number];
const EcosystemToolSchema = Type.Union(ECOSYSTEM_TOOLS.map((value) => Type.Literal(value)));

export const ECOSYSTEM_SCOPES = ['global', 'repo'] as const;
export type EcosystemScope = (typeof ECOSYSTEM_SCOPES)[number];
const EcosystemScopeSchema = Type.Union(ECOSYSTEM_SCOPES.map((value) => Type.Literal(value)));

export const ECOSYSTEM_OWNERS = ['me', 'repo'] as const;
export type EcosystemOwner = (typeof ECOSYSTEM_OWNERS)[number];
const EcosystemOwnerSchema = Type.Union(ECOSYSTEM_OWNERS.map((value) => Type.Literal(value)));

export const ECOSYSTEM_DECISIONS = ['keep', 'merge', 'move', 'archive', 'remove'] as const;
export type EcosystemDecision = (typeof ECOSYSTEM_DECISIONS)[number];
const EcosystemDecisionSchema = Type.Union(ECOSYSTEM_DECISIONS.map((value) => Type.Literal(value)));

export const EcosystemManifestEntry = Type.Object(
  {
    path: Type.String({ minLength: 1 }),
    kind: EcosystemItemKindSchema,
    tool: EcosystemToolSchema,
    scope: EcosystemScopeSchema,
    owner: EcosystemOwnerSchema,
    bytes: Type.Integer({ minimum: 0 }),
    alwaysOnTokens: Type.Integer({ minimum: 0 }),
    onDemandTokens: Type.Integer({ minimum: 0 }),
    duplicateGroup: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
    mcpWriteTools: Type.Union([Type.Array(Type.String()), Type.Null()]),
    lastModified: IsoDateSchema,
    decision: Type.Union([EcosystemDecisionSchema, Type.Null()]),
  },
  objectOptions,
);
export type EcosystemManifestEntry = Static<typeof EcosystemManifestEntry>;
