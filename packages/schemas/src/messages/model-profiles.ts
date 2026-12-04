// SPDX-License-Identifier: Apache-2.0
// Model profiles for background jobs. Restricted data never goes to a model provider and local
// providers must use a loopback baseUrl.
//
// Model classes use the canonical vocabulary; an illustrative `strong` judge maps to `deep-reasoner`.

import { Type, type Static } from '@sinclair/typebox';

import { ModelClassSchema } from '../common';

const objectOptions = { additionalProperties: false as const };

export const MODEL_JOB_TYPES = ['decision', 'extraction', 'summary', 'judge', 'embedding'] as const;
export type ModelJobType = (typeof MODEL_JOB_TYPES)[number];

export const MODEL_PROVIDERS = ['cursor', 'local', 'api'] as const;
export type ModelProvider = (typeof MODEL_PROVIDERS)[number];
const ModelProviderSchema = Type.Union(MODEL_PROVIDERS.map((value) => Type.Literal(value)));

const LoopbackBaseUrlSchema = Type.String({
  pattern: '^https?://(?:127\\.0\\.0\\.1|localhost|\\[::1\\])(?::[0-9]{1,5})?(?:/[^\\s]*)?$',
});

const ModelDataPolicyAllowedClassificationSchema = Type.Union([
  Type.Literal('public'),
  Type.Literal('internal'),
  Type.Literal('confidential'),
]);

export const ModelDataPolicy = Type.Object(
  {
    allowCode: Type.Boolean(),
    allowedClassifications: Type.Array(ModelDataPolicyAllowedClassificationSchema),
    neverSend: Type.Array(Type.String()),
  },
  objectOptions,
);
export type ModelDataPolicy = Static<typeof ModelDataPolicy>;

export const ModelJobProfile = Type.Object(
  {
    provider: ModelProviderSchema,
    model: Type.Optional(Type.String({ minLength: 1 })),
    modelClass: Type.Optional(ModelClassSchema),
    params: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
    fallback: Type.Optional(Type.Literal('cursor')),
    budget: Type.Optional(
      Type.Object(
        {
          nightlyMinutes: Type.Optional(Type.Integer({ minimum: 0 })),
        },
        objectOptions,
      ),
    ),
    enabled: Type.Optional(Type.Boolean()),
  },
  objectOptions,
);
export type ModelJobProfile = Static<typeof ModelJobProfile>;

const ModelProvidersSchema = Type.Object(
  {
    local: Type.Optional(
      Type.Object(
        {
          baseUrl: LoopbackBaseUrlSchema,
        },
        objectOptions,
      ),
    ),
    api: Type.Optional(
      Type.Object(
        {
          enabled: Type.Boolean(),
          approvedProviderRequired: Type.Boolean(),
        },
        objectOptions,
      ),
    ),
  },
  objectOptions,
);

export const ModelProfiles = Type.Object(
  {
    jobs: Type.Record(Type.String(), ModelJobProfile),
    dataPolicy: ModelDataPolicy,
    providers: ModelProvidersSchema,
  },
  objectOptions,
);
export type ModelProfiles = Static<typeof ModelProfiles>;
