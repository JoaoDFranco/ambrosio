// SPDX-License-Identifier: Apache-2.0
// Harness vocabulary: descriptors, readiness probes, artifact IR, run mounts and turn contracts.

import { Type, type Static } from '@sinclair/typebox';

import {
  HarnessKindSchema,
  Iso8601Schema,
  SemVerSchema,
  Sha256RefSchema,
  type HarnessKind,
} from '../common';
import { ToolPolicy } from '../runtime/tool-policy';

const objectOptions = { additionalProperties: false as const };

const SLUG_PATTERN = '^[a-z0-9][a-z0-9-]{0,63}$';
/** Workspace-relative path: no leading slash, no drive letter, no `..` segment. */
const RELATIVE_PATH_PATTERN = '^(?![A-Za-z]:)(?!/)(?!.*(?:^|/)\\.\\.(?:/|$))[^\\0]+$';

export const RelativePathSchema = Type.String({ minLength: 1, pattern: RELATIVE_PATH_PATTERN });

export const HarnessDescriptorSchema = Type.Object(
  {
    kind: HarnessKindSchema,
    binaryName: Type.String({ minLength: 1 }),
    minVersion: SemVerSchema,
    supportsNativeHooks: Type.Boolean(),
    supportsStructuredStream: Type.Boolean(),
    artifactDirs: Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }),
  },
  { ...objectOptions, $id: 'HarnessDescriptor' },
);
export type HarnessDescriptor = Static<typeof HarnessDescriptorSchema>;

export const HARNESS_DESCRIPTORS: Readonly<Record<HarnessKind, HarnessDescriptor>> = Object.freeze({
  cursor: {
    kind: 'cursor',
    binaryName: 'cursor-agent',
    minVersion: '1.0.0',
    supportsNativeHooks: true,
    supportsStructuredStream: true,
    artifactDirs: ['.cursor'],
  },
  'claude-code': {
    kind: 'claude-code',
    binaryName: 'claude',
    minVersion: '1.0.0',
    supportsNativeHooks: true,
    supportsStructuredStream: true,
    artifactDirs: ['.claude'],
  },
  codex: {
    kind: 'codex',
    binaryName: 'codex',
    minVersion: '0.1.0',
    supportsNativeHooks: false,
    supportsStructuredStream: true,
    artifactDirs: ['.codex'],
  },
  gemini: {
    kind: 'gemini',
    binaryName: 'gemini',
    minVersion: '0.1.0',
    supportsNativeHooks: false,
    supportsStructuredStream: true,
    artifactDirs: ['.gemini'],
  },
  opencode: {
    kind: 'opencode',
    binaryName: 'opencode',
    minVersion: '0.1.0',
    supportsNativeHooks: false,
    supportsStructuredStream: true,
    artifactDirs: ['.opencode'],
  },
});

/** Readiness booleans only; no credential, token or credential path is representable. */
export const HarnessProbeResultSchema = Type.Object(
  {
    kind: HarnessKindSchema,
    binaryFound: Type.Boolean(),
    version: Type.Optional(SemVerSchema),
    versionCompatible: Type.Boolean(),
    authReady: Type.Boolean(),
    checkedAt: Iso8601Schema,
  },
  { ...objectOptions, $id: 'HarnessProbeResult' },
);
export type HarnessProbeResult = Static<typeof HarnessProbeResultSchema>;

export const ARTIFACT_IR_KINDS = ['rule', 'skill', 'subagent', 'command', 'hook'] as const;
export type ArtifactIrKind = (typeof ARTIFACT_IR_KINDS)[number];
export const ArtifactIrKindSchema = Type.Union(
  ARTIFACT_IR_KINDS.map((value) => Type.Literal(value)),
);

export const HarnessArtifactIrSchema = Type.Object(
  {
    kind: ArtifactIrKindSchema,
    name: Type.String({ pattern: SLUG_PATTERN }),
    sourceHarness: HarnessKindSchema,
    sourcePath: RelativePathSchema,
    frontmatter: Type.Record(Type.String(), Type.String()),
    body: Type.String(),
    appliesTo: Type.Array(Type.String()),
    contentSha256: Sha256RefSchema,
  },
  { ...objectOptions, $id: 'HarnessArtifactIr' },
);
export type HarnessArtifactIr = Static<typeof HarnessArtifactIrSchema>;

export const HarnessArtifactBundleSchema = Type.Object(
  {
    artifacts: Type.Array(HarnessArtifactIrSchema),
    bundleSha256: Sha256RefSchema,
  },
  { ...objectOptions, $id: 'HarnessArtifactBundle' },
);
export type HarnessArtifactBundle = Static<typeof HarnessArtifactBundleSchema>;

export const READ_ONLY_MOUNT_LABELS = [
  'repo_shadow',
  'context_pack',
  'tool_policy',
  'hooks',
] as const;
export type ReadOnlyMountLabel = (typeof READ_ONLY_MOUNT_LABELS)[number];

export const HarnessMountSchema = Type.Object(
  {
    runId: Type.String({ minLength: 1 }),
    stepId: Type.String({ minLength: 1 }),
    mountRelativeDir: RelativePathSchema,
    readOnlyMounts: Type.Array(
      Type.Object(
        {
          label: Type.Union(READ_ONLY_MOUNT_LABELS.map((value) => Type.Literal(value))),
          relativePath: RelativePathSchema,
        },
        objectOptions,
      ),
    ),
  },
  { ...objectOptions, $id: 'HarnessMount' },
);
export type HarnessMount = Static<typeof HarnessMountSchema>;

export const MODEL_ROLES = ['carbon_max', 'opus_max', 'local_l2', 'local_l1'] as const;
export type ModelRole = (typeof MODEL_ROLES)[number];
export const ModelRoleSchema = Type.Union(MODEL_ROLES.map((value) => Type.Literal(value)));

export const REASONING_TIERS = ['max', 'high', 'medium', 'low'] as const;
export type ReasoningTier = (typeof REASONING_TIERS)[number];
export const ReasoningTierSchema = Type.Union(REASONING_TIERS.map((value) => Type.Literal(value)));

export const MODEL_FAMILY_KINDS = ['frontier_cloud', 'open_weight'] as const;
export type ModelFamilyKind = (typeof MODEL_FAMILY_KINDS)[number];

export const ModelFamilyRefSchema = Type.Object(
  {
    familyId: Type.String({ minLength: 1 }),
    kind: Type.Union(MODEL_FAMILY_KINDS.map((value) => Type.Literal(value))),
    parameterBillions: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
  },
  { ...objectOptions, $id: 'ModelFamilyRef' },
);
export type ModelFamilyRef = Static<typeof ModelFamilyRefSchema>;

export const HarnessTurnRequestSchema = Type.Object(
  {
    runId: Type.String({ minLength: 1 }),
    stepId: Type.String({ minLength: 1 }),
    harness: HarnessKindSchema,
    modelRole: ModelRoleSchema,
    modelFamily: ModelFamilyRefSchema,
    reasoningTier: ReasoningTierSchema,
    planHash: Sha256RefSchema,
    policyBundleHash: Sha256RefSchema,
    brainWatermark: Type.Integer({ minimum: 0 }),
    mount: HarnessMountSchema,
    toolPolicy: ToolPolicy,
    airgapped: Type.Boolean(),
  },
  { ...objectOptions, $id: 'HarnessTurnRequest' },
);
export type HarnessTurnRequest = Static<typeof HarnessTurnRequestSchema>;

const TurnArtifactSchema = Type.Object(
  { path: RelativePathSchema, sha256: Sha256RefSchema },
  objectOptions,
);

export const HarnessTurnOutcomeSchema = Type.Union(
  (['succeeded', 'failed', 'cancelled', 'blocked_by_cage'] as const).map((status) =>
    Type.Object(
      {
        status: Type.Literal(status),
        exitCode: Type.Integer(),
        artifacts: Type.Array(TurnArtifactSchema),
        cageViolations: Type.Array(Type.String()),
      },
      objectOptions,
    ),
  ),
  { $id: 'HarnessTurnOutcome' },
);
export type HarnessTurnOutcome = Static<typeof HarnessTurnOutcomeSchema>;
