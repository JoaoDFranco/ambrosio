// SPDX-License-Identifier: Apache-2.0
// Agent package catalogue: quarantined import, three-tier scan, verified-only activation,
// `.ambpack` export, non-mutating flavour overlays and bag decisions.

import { Type, type Static } from '@sinclair/typebox';

import {
  CursorPage,
  NamespacedKeySchema,
  ProblemDetailsSchema,
  SemVerSchema,
  Sha256RefSchema,
  UuidSchema,
} from '../../common';
import { KnowledgeReference } from '../../messages/knowledge-reference';
import {
  PackageCategorySchema,
  PackageFlavourOverlaySchema,
  StorageScopeSchema,
} from '../../v2/package-manifest-v2';
import type { ApiRoute } from '../session';

const objectOptions = { additionalProperties: false as const };

export const PACKAGE_QUARANTINE_STATUSES = ['quarantined', 'scanning', 'blocked', 'verified'] as const;
export type PackageQuarantineStatusValue = (typeof PACKAGE_QUARANTINE_STATUSES)[number];
export const PackageQuarantineStatusSchema = Type.Union(
  PACKAGE_QUARANTINE_STATUSES.map((value) => Type.Literal(value)),
);

export const PackageKeyParams = Type.Object({ key: NamespacedKeySchema }, objectOptions);
export type PackageKeyParams = Static<typeof PackageKeyParams>;

export const ListPackagesQuery = Type.Object(
  {
    category: Type.Optional(PackageCategorySchema),
    tag: Type.Optional(Type.String({ minLength: 1 })),
    status: Type.Optional(PackageQuarantineStatusSchema),
    cursor: Type.Optional(Type.String()),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
  },
  objectOptions,
);
export type ListPackagesQuery = Static<typeof ListPackagesQuery>;

export const PACKAGE_TRUST_STATES = ['trial', 'trusted', 'disabled'] as const;
export type PackageTrustState = (typeof PACKAGE_TRUST_STATES)[number];
export const PackageTrustStateSchema = Type.Union(
  PACKAGE_TRUST_STATES.map((value) => Type.Literal(value)),
);

export const ScanPackageRequest = Type.Object({}, objectOptions);
export type ScanPackageRequest = Static<typeof ScanPackageRequest>;

/** Outcome of the three scan tiers; it carries counts and scores, never package contents. */
export const ScanPackageResponse = Type.Object(
  {
    status: PackageQuarantineStatusSchema,
    failedTier: Type.Union([Type.Literal(1), Type.Literal(2), Type.Literal(3), Type.Null()]),
    sarifSummary: Type.Object(
      {
        critical: Type.Integer({ minimum: 0 }),
        high: Type.Integer({ minimum: 0 }),
        medium: Type.Integer({ minimum: 0 }),
        low: Type.Integer({ minimum: 0 }),
      },
      objectOptions,
    ),
    tokenCount: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
    duplicateSimilarity: Type.Union([Type.Number({ minimum: 0, maximum: 1 }), Type.Null()]),
    lift: Type.Union([Type.Number(), Type.Null()]),
  },
  objectOptions,
);
export type ScanPackageResponse = Static<typeof ScanPackageResponse>;

export const PackageCardSchema = Type.Object(
  {
    key: NamespacedKeySchema,
    version: SemVerSchema,
    description: Type.String(),
    category: PackageCategorySchema,
    featureTags: Type.Array(Type.String()),
    repoTags: Type.Array(Type.String()),
    quarantineStatus: PackageQuarantineStatusSchema,
    activated: Type.Boolean(),
    securityBadge: Type.Union([
      Type.Literal('passed'),
      Type.Literal('blocked'),
      Type.Literal('pending'),
    ]),
    liftBadge: Type.Union([Type.Literal('evaluated'), Type.Literal('unevaluated')]),
    trust: Type.Optional(PackageTrustStateSchema),
    storageScope: Type.Optional(StorageScopeSchema),
    scan: Type.Optional(ScanPackageResponse),
  },
  objectOptions,
);
export type PackageCard = Static<typeof PackageCardSchema>;

export const PackageListResponse = CursorPage(PackageCardSchema);
export type PackageListResponse = Static<typeof PackageListResponse>;

export const ImportPackageRequest = Type.Object(
  {
    source: Type.Union([
      Type.Object(
        { kind: Type.Literal('path'), ref: Type.String({ minLength: 1 }) },
        objectOptions,
      ),
      Type.Object(
        { kind: Type.Literal('archive'), ref: Type.String({ minLength: 1 }) },
        objectOptions,
      ),
      Type.Object(
        {
          kind: Type.Literal('git'),
          ref: Type.String({ minLength: 1 }),
          commit: Type.String({ pattern: '^[0-9a-f]{40}$' }),
        },
        objectOptions,
      ),
    ]),
  },
  objectOptions,
);
export type ImportPackageRequest = Static<typeof ImportPackageRequest>;

export const ImportPackageResponse = Type.Object(
  {
    status: Type.Literal('quarantined'),
    staged: Type.Array(NamespacedKeySchema),
    rejected: Type.Array(
      Type.Object(
        {
          index: Type.Integer({ minimum: 0 }),
          key: Type.Union([Type.String({ minLength: 1 }), Type.Null()]),
          code: Type.String({ minLength: 1 }),
          message: Type.String({ minLength: 1 }),
        },
        objectOptions,
      ),
    ),
  },
  objectOptions,
);
export type ImportPackageResponse = Static<typeof ImportPackageResponse>;

export const ActivatePackageRequest = Type.Object(
  {
    version: SemVerSchema,
    approvalId: Type.Optional(UuidSchema),
  },
  objectOptions,
);
export type ActivatePackageRequest = Static<typeof ActivatePackageRequest>;

export const ActivatePackageResponse = Type.Object(
  {
    key: NamespacedKeySchema,
    version: SemVerSchema,
    activated: Type.Literal(true),
    contentHash: Sha256RefSchema,
  },
  objectOptions,
);
export type ActivatePackageResponse = Static<typeof ActivatePackageResponse>;

export const ExportPackagesRequest = Type.Object(
  { tag: Type.String({ minLength: 1 }) },
  objectOptions,
);
export type ExportPackagesRequest = Static<typeof ExportPackagesRequest>;

export const PutPackageFlavourRequest = PackageFlavourOverlaySchema;
export type PutPackageFlavourRequest = Static<typeof PutPackageFlavourRequest>;

export const PackageFlavourResponse = Type.Object(
  {
    key: NamespacedKeySchema,
    basePackage: Type.Object(
      { key: NamespacedKeySchema, versionRange: Type.String({ minLength: 1 }) },
      objectOptions,
    ),
    mutatesPackage: Type.Literal(false),
  },
  objectOptions,
);
export type PackageFlavourResponse = Static<typeof PackageFlavourResponse>;

const packageBagDecisionBase = {
  referenceId: UuidSchema,
  baseReferenceRev: Type.Integer({ minimum: 1 }),
  payloadHash: Sha256RefSchema,
  approvalId: UuidSchema,
};

export const PackageBagDecisionRequest = Type.Union([
  Type.Object(
    { ...packageBagDecisionBase, decision: Type.Literal('accept') },
    objectOptions,
  ),
  Type.Object(
    {
      ...packageBagDecisionBase,
      decision: Type.Literal('reject'),
      reason: Type.Optional(Type.String()),
    },
    objectOptions,
  ),
  Type.Object(
    {
      ...packageBagDecisionBase,
      decision: Type.Literal('retire'),
      reason: Type.Optional(Type.String()),
    },
    objectOptions,
  ),
]);
export type PackageBagDecisionRequest = Static<typeof PackageBagDecisionRequest>;

export const PACKAGES_V2_ROUTES = [
  {
    method: 'GET',
    path: '/packages',
    query: ListPackagesQuery,
    response: PackageListResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/packages/import',
    body: ImportPackageRequest,
    response: ImportPackageResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/packages/{key}/scan',
    params: PackageKeyParams,
    body: ScanPackageRequest,
    response: ScanPackageResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/packages/{key}/activate',
    params: PackageKeyParams,
    body: ActivatePackageRequest,
    response: ActivatePackageResponse,
    approvalAction: 'package.activate',
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/packages/export',
    body: ExportPackagesRequest,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'PUT',
    path: '/packages/{key}/flavour',
    params: PackageKeyParams,
    body: PutPackageFlavourRequest,
    response: PackageFlavourResponse,
    errors: ProblemDetailsSchema,
  },
  {
    method: 'POST',
    path: '/packages/{key}/bag-decisions',
    params: PackageKeyParams,
    body: PackageBagDecisionRequest,
    response: KnowledgeReference,
    approvalAction: 'knowledge.accept',
    errors: ProblemDetailsSchema,
  },
] as const satisfies readonly ApiRoute[];
