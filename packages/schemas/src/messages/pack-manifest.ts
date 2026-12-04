// SPDX-License-Identifier: Apache-2.0
// Configuration pack manifest.

import { Type, type Static } from '@sinclair/typebox';

import { LayerSchema, SemVerRangeSchema, SemVerSchema, VisibilitySchema } from '../common';

const objectOptions = { additionalProperties: false as const };

const LockedConfigKeySchema = Type.String({
  pattern: '^[a-zA-Z0-9]+(\\.[a-zA-Z0-9]+)+$',
});

const PackMetadataSchema = Type.Object(
  {
    id: Type.String({ minLength: 1 }),
    version: SemVerSchema,
    visibility: VisibilitySchema,
  },
  objectOptions,
);

const PackRequiresSchema = Type.Object(
  {
    ambrosio: SemVerRangeSchema,
  },
  objectOptions,
);

const PackSpecSchema = Type.Object(
  {
    requires: PackRequiresSchema,
    dependsOn: Type.Array(Type.String()),
    layer: LayerSchema,
    locked: Type.Array(LockedConfigKeySchema),
    contents: Type.Array(Type.String(), { minItems: 1 }),
  },
  objectOptions,
);

export const PackManifest = Type.Object(
  {
    apiVersion: Type.Union([Type.Literal('ambrosio/v1'), Type.Literal('ambrosio/v2')]),
    kind: Type.Literal('Pack'),
    metadata: PackMetadataSchema,
    spec: PackSpecSchema,
  },
  objectOptions,
);
export type PackManifest = Static<typeof PackManifest>;
