// SPDX-License-Identifier: Apache-2.0
// Portable package manifest v2 and the non-mutating flavour overlay that tunes a package.

import { Type, type Static, type TLiteral, type TUnion } from '@sinclair/typebox';

import { NamespacedKeySchema, SemVerSchema, Sha256RefSchema } from '../common';
import { BlueprintManifest } from '../messages/blueprint-manifest';

const objectOptions = { additionalProperties: false as const };

function literalUnion<const V extends readonly string[]>(
  values: V,
): TUnion<TLiteral<V[number]>[]> {
  return Type.Union(values.map((value) => Type.Literal(value)));
}

export const PACKAGE_CATEGORIES = [
  'Implementer',
  'Reviewer',
  'Planner',
  'Investigator',
  'Fixer',
  'Debater/Refuter',
  'Communicator',
  'Verifier',
  'Teacher/Rubber-Duck',
  'Synthesizer/Curator',
  'Automator',
] as const;
export type PackageCategory = (typeof PACKAGE_CATEGORIES)[number];
export const PackageCategorySchema = literalUnion(PACKAGE_CATEGORIES);

export const STORAGE_SCOPES = ['brain', 'external_sidecar', 'ephemeral'] as const;
export type StorageScope = (typeof STORAGE_SCOPES)[number];
export const StorageScopeSchema = literalUnion(STORAGE_SCOPES);

export const BRAIN_INGEST_MODES = ['full', 'lessons_only', 'none'] as const;
export type BrainIngestMode = (typeof BRAIN_INGEST_MODES)[number];
export const BrainIngestModeSchema = literalUnion(BRAIN_INGEST_MODES);

export const PACKAGE_PREFERRED_MODEL_ROLES = ['carbon_max', 'opus_max', 'local_jev'] as const;
export type PackagePreferredModelRole = (typeof PACKAGE_PREFERRED_MODEL_ROLES)[number];
export const PackagePreferredModelRoleSchema = literalUnion(PACKAGE_PREFERRED_MODEL_ROLES);

export const FLAVOUR_TONES = ['neutral', 'warm', 'direct', 'witty'] as const;
export type FlavourTone = (typeof FLAVOUR_TONES)[number];

export const FLAVOUR_STRICTNESS_LEVELS = ['lenient', 'standard', 'strict'] as const;
export type FlavourStrictness = (typeof FLAVOUR_STRICTNESS_LEVELS)[number];

/** Runtime, instructions, skills, tools, budgets and evals carried over from the v1 blueprint. */
export const PackageSpecV2Schema = BlueprintManifest.properties.spec;
export type PackageSpecV2 = Static<typeof PackageSpecV2Schema>;

export const PackageManifestV2Schema = Type.Object(
  {
    apiVersion: Type.Literal('ambrosio/v2'),
    kind: Type.Literal('AgentPackage'),
    key: NamespacedKeySchema,
    version: SemVerSchema,
    description: Type.String({ minLength: 1, maxLength: 400 }),
    license: Type.String({ minLength: 1 }),
    category: PackageCategorySchema,
    writingStandard: Type.Literal('ASD-STE100'),
    preferredModelRole: PackagePreferredModelRoleSchema,
    featureTags: Type.Array(Type.String({ pattern: '^(feature|area):[a-z0-9][a-z0-9-]*$' }), {
      uniqueItems: true,
    }),
    repoTags: Type.Array(Type.String({ pattern: '^repo:[A-Za-z0-9._/-]+$' }), {
      uniqueItems: true,
    }),
    requiredPorts: Type.Array(Type.String({ pattern: '^[A-Z][A-Za-z]+Port$' }), {
      uniqueItems: true,
    }),
    knowledgeBagRef: Type.Optional(Type.String()),
    storageScope: StorageScopeSchema,
    brainIngest: BrainIngestModeSchema,
    sidecar: Type.Optional(
      Type.Object(
        {
          encryption: Type.Literal('age-keychain'),
          relativeDir: Type.String({ pattern: '^sidecars/[a-z0-9][a-z0-9-]*$' }),
        },
        objectOptions,
      ),
    ),
    installScript: Type.Optional(
      Type.Object(
        {
          sandbox: Type.Literal('docker-none-net'),
          entry: Type.String({ pattern: '^scripts/[A-Za-z0-9._-]+$' }),
        },
        objectOptions,
      ),
    ),
    spec: PackageSpecV2Schema,
    contentHash: Type.Optional(Sha256RefSchema),
  },
  objectOptions,
);
export type PackageManifestV2 = Static<typeof PackageManifestV2Schema>;

export const PackageFlavourOverlaySchema = Type.Object(
  {
    apiVersion: Type.Literal('ambrosio/v2'),
    kind: Type.Literal('PackageFlavour'),
    key: NamespacedKeySchema,
    basePackage: Type.Object(
      {
        key: NamespacedKeySchema,
        versionRange: Type.String({ minLength: 1 }),
      },
      objectOptions,
    ),
    tone: Type.Optional(literalUnion(FLAVOUR_TONES)),
    strictness: Type.Optional(literalUnion(FLAVOUR_STRICTNESS_LEVELS)),
    personaSkin: Type.Optional(
      Type.Object(
        { id: Type.String({ minLength: 1 }), phrasing: Type.String({ maxLength: 600 }) },
        objectOptions,
      ),
    ),
    promptOverlay: Type.Optional(Type.String({ maxLength: 4000 })),
  },
  objectOptions,
);
export type PackageFlavourOverlay = Static<typeof PackageFlavourOverlaySchema>;
