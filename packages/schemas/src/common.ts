// SPDX-License-Identifier: Apache-2.0
// Shared TypeBox primitives and closed unions used by API, CLI and message schemas.

import { DEFAULT_PAGE_LIMIT, ERROR_CODES, MAX_PAGE_LIMIT } from '@ambrosio/kernel';
import type { Page } from '@ambrosio/kernel';
import {
  Type,
  type Static,
  type TArray,
  type TNull,
  type TObject,
  type TSchema,
  type TString,
  type TUnion,
} from '@sinclair/typebox';

/** Default chosen: fixed localhost HTTP port so the CLI and UI find the server without discovery. */
export const DEFAULT_SERVER_PORT = 3000 as const;

/** CSRF header name required on every mutating API request. */
export const CSRF_HEADER_NAME = 'x-ambrosio-csrf' as const;

/** Constant header value browsers send on cookie-authenticated mutations (the server checks presence only). */
export const CSRF_HEADER_VALUE = 'same-origin' as const;

const objectOptions = { additionalProperties: false as const };

export const UuidSchema = Type.String({
  pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$',
});
export type Uuid = Static<typeof UuidSchema>;

export const IdSchema = Type.String({ minLength: 1 });
export type Id = Static<typeof IdSchema>;

export const Iso8601Schema = Type.String({
  pattern:
    '^(?:19|20)\\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\\d|3[01])T(?:[01]\\d|2[0-3]):[0-5]\\d:[0-5]\\d(?:\\.\\d{1,9})?(?:Z|[+-](?:[01]\\d|2[0-3]):[0-5]\\d)$',
});
export type Iso8601 = Static<typeof Iso8601Schema>;

export const IsoDateSchema = Type.String({
  pattern: '^(?:19|20)\\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\\d|3[01])$',
});
export type IsoDate = Static<typeof IsoDateSchema>;

export const HhMmSchema = Type.String({ pattern: '^([01]\\d|2[0-3]):[0-5]\\d$' });
export type HhMm = Static<typeof HhMmSchema>;

export const SemVerSchema = Type.String({
  pattern:
    '^(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)(?:-((?:0|[1-9]\\d*|\\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\\.(?:0|[1-9]\\d*|\\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\\+([0-9a-zA-Z-]+(?:\\.[0-9a-zA-Z-]+)*))?$',
});
export type SemVer = Static<typeof SemVerSchema>;

export const SemVerRangeSchema = Type.String({ minLength: 1 });
export type SemVerRange = Static<typeof SemVerRangeSchema>;

export const Sha256RefSchema = Type.String({ pattern: '^sha256:[0-9a-f]{64}$' });
export type Sha256Ref = Static<typeof Sha256RefSchema>;

export const GitShaSchema = Type.String({ pattern: '^([0-9a-f]{40}|[0-9a-f]{64})$' });
export type GitSha = Static<typeof GitShaSchema>;

export const UnitRefSchema = Type.String({
  pattern: '^[a-z0-9][a-z0-9._-]*@r[1-9][0-9]*$',
});
export type UnitRef = Static<typeof UnitRefSchema>;

export const RepoNameSchema = Type.String({ pattern: '^[^/\\s]+/[^/\\s]+$' });
export type RepoName = Static<typeof RepoNameSchema>;

export const NamespacedKeySchema = Type.String({
  pattern: '^[a-z0-9]+(-[a-z0-9]+)*(\\/[a-z0-9]+(-[a-z0-9]+)*)*$',
});
export type NamespacedKey = Static<typeof NamespacedKeySchema>;

export const CLASSIFICATIONS = ['public', 'internal', 'confidential', 'restricted'] as const;
export type Classification = (typeof CLASSIFICATIONS)[number];
export const ClassificationSchema = Type.Union(CLASSIFICATIONS.map((value) => Type.Literal(value)));

export const LAYERS = ['core', 'org', 'brain', 'project', 'personal', 'run'] as const;
export type Layer = (typeof LAYERS)[number];
export const LayerSchema = Type.Union(LAYERS.map((value) => Type.Literal(value)));
export const LAYER_ORDER: readonly Layer[] = LAYERS;

export const BAG_LAYERS = ['public', 'team', 'personal'] as const;
export type BagLayer = (typeof BAG_LAYERS)[number];
export const BagLayerSchema = Type.Union(BAG_LAYERS.map((value) => Type.Literal(value)));

export const VISIBILITIES = ['public', 'private'] as const;
export type Visibility = (typeof VISIBILITIES)[number];
export const VisibilitySchema = Type.Union(VISIBILITIES.map((value) => Type.Literal(value)));

export const INTAKE_DEPTHS = ['baseline', 'standard', 'deep'] as const;
export type IntakeDepth = (typeof INTAKE_DEPTHS)[number];
export const IntakeDepthSchema = Type.Union(INTAKE_DEPTHS.map((value) => Type.Literal(value)));

export const WORK_ORIGINS = ['studio', 'imported', 'local'] as const;
export type WorkOrigin = (typeof WORK_ORIGINS)[number];
export const WorkOriginSchema = Type.Union(WORK_ORIGINS.map((value) => Type.Literal(value)));

export const CONFIDENCES = ['verified', 'supported', 'inferred', 'disputed', 'stale'] as const;
export type Confidence = (typeof CONFIDENCES)[number];
export const ConfidenceSchema = Type.Union(CONFIDENCES.map((value) => Type.Literal(value)));

export const PR_DEPENDENCY_KINDS = [
  'stacked_on',
  'merge_after',
  'deploy_after',
  'ships_with',
] as const;
export type PrDependencyKind = (typeof PR_DEPENDENCY_KINDS)[number];
export const PrDependencyKindSchema = Type.Union(
  PR_DEPENDENCY_KINDS.map((value) => Type.Literal(value)),
);

export const CURSOR_USAGES = ['low', 'medium', 'high'] as const;
export type CursorUsage = (typeof CURSOR_USAGES)[number];
export const CursorUsageSchema = Type.Union(CURSOR_USAGES.map((value) => Type.Literal(value)));

export const MODEL_CLASSES = [
  'fast-coder',
  'planner',
  'writer',
  'deep-reasoner',
  'reviewer',
  'verifier',
] as const;
export type ModelClass = (typeof MODEL_CLASSES)[number];
export const ModelClassSchema = Type.Union(MODEL_CLASSES.map((value) => Type.Literal(value)));

export const RUNNER_KINDS = [
  'cursor-sdk-local',
  'cursor-cli',
  'cursor-cloud',
  'claude-code',
  'manual',
] as const;
export type RunnerKind = (typeof RUNNER_KINDS)[number];
export const RunnerKindSchema = Type.Union(RUNNER_KINDS.map((value) => Type.Literal(value)));

export const HARNESS_KINDS = ['cursor', 'claude-code', 'codex', 'gemini', 'opencode'] as const;
export type HarnessKind = (typeof HARNESS_KINDS)[number];
export const HarnessKindSchema = Type.Union(HARNESS_KINDS.map((value) => Type.Literal(value)));

export const THINKING_LEVELS = ['low', 'medium', 'high'] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];
export const ThinkingLevelSchema = Type.Union(THINKING_LEVELS.map((value) => Type.Literal(value)));

export const ErrorCodeSchema = Type.Union(
  ERROR_CODES.map((code: (typeof ERROR_CODES)[number]) => Type.Literal(code)),
);
export type ErrorCode = Static<typeof ErrorCodeSchema>;

export const ProblemDetailsSchema = Type.Object(
  {
    type: Type.String(),
    title: Type.String(),
    status: Type.Integer({ minimum: 400, maximum: 599 }),
    detail: Type.Optional(Type.String()),
    instance: Type.Optional(Type.String()),
    code: ErrorCodeSchema,
    details: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  },
  objectOptions,
);
export type ProblemDetails = Static<typeof ProblemDetailsSchema>;

type CursorPageSchema<T extends TSchema> = TObject<{
  items: TArray<T>;
  nextCursor: TUnion<[TString, TNull]>;
}>;

export function CursorPage<T extends TSchema>(itemSchema: T): CursorPageSchema<T> {
  return Type.Object(
    {
      items: Type.Array(itemSchema),
      nextCursor: Type.Union([Type.String(), Type.Null()]),
    },
    objectOptions,
  );
}

export type CursorPageOf<T> = Page<T>;

export const PAGE_LIMIT_DEFAULT = DEFAULT_PAGE_LIMIT;
export const PAGE_LIMIT_MAX = MAX_PAGE_LIMIT;

export const PageQuerySchema = Type.Object(
  {
    cursor: Type.Optional(Type.String()),
    limit: Type.Optional(Type.Integer({ minimum: 1, maximum: PAGE_LIMIT_MAX })),
  },
  objectOptions,
);
export type PageQuery = Static<typeof PageQuerySchema>;
