// SPDX-License-Identifier: Apache-2.0
// Pack install, trust, lint and policy bundle API DTOs.

import { Type, type Static } from '@sinclair/typebox';

import {
  GitShaSchema,
  IdSchema,
  Iso8601Schema,
  LayerSchema,
  NamespacedKeySchema,
  ProblemDetailsSchema,
  SemVerSchema,
  Sha256RefSchema,
  VisibilitySchema,
} from '../common';
import { PolicyBundle } from '../messages/policy';
import type { ApiRoute } from './session';

const objectOptions = { additionalProperties: false as const };

export const PacksResponse = Type.Object(
  {
    items: Type.Array(
      Type.Object(
        {
          id: IdSchema,
          version: SemVerSchema,
          layer: LayerSchema,
          visibility: VisibilitySchema,
          source: Type.String({ minLength: 1 }),
          hash: Sha256RefSchema,
          trusted: Type.Boolean(),
          installedAt: Iso8601Schema,
        },
        objectOptions,
      ),
    ),
  },
  objectOptions,
);
export type PacksResponse = Static<typeof PacksResponse>;

const ImportPackPathSourceSchema = Type.Object(
  {
    kind: Type.Literal('path'),
    ref: Type.String({ minLength: 1 }),
  },
  objectOptions,
);

const ImportPackArchiveSourceSchema = Type.Object(
  {
    kind: Type.Literal('archive'),
    ref: Type.String({ minLength: 1 }),
  },
  objectOptions,
);

const ImportPackGitSourceSchema = Type.Object(
  {
    kind: Type.Literal('git'),
    ref: Type.String({ minLength: 1 }),
    commit: GitShaSchema,
  },
  objectOptions,
);

export const ImportPackRequest = Type.Object(
  {
    source: Type.Union([
      ImportPackPathSourceSchema,
      ImportPackArchiveSourceSchema,
      ImportPackGitSourceSchema,
    ]),
  },
  objectOptions,
);
export type ImportPackRequest = Static<typeof ImportPackRequest>;

export const PackInstallResponse = Type.Object(
  {
    id: IdSchema,
    version: SemVerSchema,
    layer: LayerSchema,
    hash: Sha256RefSchema,
    installedAt: Iso8601Schema,
  },
  objectOptions,
);
export type PackInstallResponse = Static<typeof PackInstallResponse>;

export const PackParams = Type.Object({ id: IdSchema }, objectOptions);
export type PackParams = Static<typeof PackParams>;

export const TrustPackRequest = Type.Object(
  {
    version: SemVerSchema,
    contentHash: Sha256RefSchema,
  },
  objectOptions,
);
export type TrustPackRequest = Static<typeof TrustPackRequest>;

export const LintPacksQuery = Type.Object(
  {
    path: Type.Optional(Type.String({ minLength: 1 })),
  },
  objectOptions,
);
export type LintPacksQuery = Static<typeof LintPacksQuery>;

const LintSeveritySchema = Type.Union([Type.Literal('error'), Type.Literal('warning')]);

export const PackLintResponse = Type.Object(
  {
    ok: Type.Boolean(),
    issues: Type.Array(
      Type.Object(
        {
          path: Type.String({ minLength: 1 }),
          severity: LintSeveritySchema,
          rule: Type.String({ minLength: 1 }),
          message: Type.String({ minLength: 1 }),
        },
        objectOptions,
      ),
    ),
  },
  objectOptions,
);
export type PackLintResponse = Static<typeof PackLintResponse>;

export const PolicyBundleParams = Type.Object({ key: NamespacedKeySchema }, objectOptions);
export type PolicyBundleParams = Static<typeof PolicyBundleParams>;

export const PolicyBundleResponse = PolicyBundle;
export type PolicyBundleResponse = Static<typeof PolicyBundleResponse>;

export const PACKS_ROUTES = [
  {
    method: 'GET',
    path: '/packs',
    response: PacksResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/packs/import',
    body: ImportPackRequest,
    response: PackInstallResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/packs/{id}/trust',
    params: PackParams,
    body: TrustPackRequest,
    response: PackInstallResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/packs/lint',
    query: LintPacksQuery,
    response: PackLintResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'GET',
    path: '/policies/bundles/{key}',
    params: PolicyBundleParams,
    response: PolicyBundleResponse,
    errors: ProblemDetailsSchema,
  },
] as const satisfies readonly ApiRoute[];
