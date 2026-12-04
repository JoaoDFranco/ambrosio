// SPDX-License-Identifier: Apache-2.0
// Immutable source snapshots and ingest pipeline constants.

import {
  appError,
  err,
  ok,
  PAYLOAD_HASH_PREFIX,
  sha256Hex,
  toIso,
  type AppError,
  type Clock,
  type Iso8601,
  type Result,
} from '@ambrosio/kernel';
import { CLASSIFICATIONS, type Classification } from '@ambrosio/schemas';

export const SOURCE_KINDS = [
  'note',
  'slab_export',
  'gdoc_export',
  'ticket_issue',
  'pr',
  'code_file',
  'run',
  'review',
  'book',
  'paper',
  'web',
] as const;
export type SourceKind = (typeof SOURCE_KINDS)[number];

export const INGEST_MODES = ['form', 'upload', 'paste'] as const;
export type IngestMode = (typeof INGEST_MODES)[number];

export const INGEST_PIPELINE_STAGES = [
  'snapshot',
  'classification',
  'convert',
  'segment',
  'extract',
  'dedupe',
  'propose',
] as const;
export type IngestPipelineStage = (typeof INGEST_PIPELINE_STAGES)[number];

export const SOURCE_ORIGINS = ['human', 'machine'] as const;
export type SourceOrigin = (typeof SOURCE_ORIGINS)[number];

export type SourceSnapshot = {
  readonly id: string;
  readonly workspaceId: string;
  readonly kind: SourceKind;
  readonly uri: string | null;
  readonly title: string | null;
  readonly contentHash: string;
  readonly origin: SourceOrigin;
  readonly classification: Classification;
  readonly capturedAt: Iso8601;
  readonly capturedBy: string;
};

export type CreateSourceSnapshotInput = {
  readonly id: string;
  readonly workspaceId: string;
  readonly kind: SourceKind;
  readonly uri?: string | null;
  readonly title?: string | null;
  readonly content: string;
  readonly origin: SourceOrigin;
  readonly classification: Classification;
  readonly capturedBy: string;
};

function contentHashFor(content: string): string {
  return `${PAYLOAD_HASH_PREFIX}${sha256Hex(content)}`;
}

function isClassification(value: string): value is Classification {
  return (CLASSIFICATIONS as readonly string[]).includes(value);
}

/** Creates an immutable snapshot; restricted classification is rejected. */
export function createSourceSnapshot(
  input: CreateSourceSnapshotInput,
  clock: Clock,
): Result<SourceSnapshot, AppError> {
  if (!isClassification(input.classification)) {
    return err(appError('validation_failed', 'classification is not supported'));
  }
  if (input.classification === 'restricted') {
    return err(appError('forbidden', 'restricted source content cannot be ingested'));
  }

  return ok({
    id: input.id,
    workspaceId: input.workspaceId,
    kind: input.kind,
    uri: input.uri ?? null,
    title: input.title ?? null,
    contentHash: contentHashFor(input.content),
    origin: input.origin,
    classification: input.classification,
    capturedAt: toIso(clock.now()),
    capturedBy: input.capturedBy,
  });
}

/** Finds an existing snapshot in the workspace with the same content hash. */
export function findExistingSnapshot(
  snapshots: readonly SourceSnapshot[],
  workspaceId: string,
  content: string,
): SourceSnapshot | null {
  const hash = contentHashFor(content);
  for (const snapshot of snapshots) {
    if (snapshot.workspaceId === workspaceId && snapshot.contentHash === hash) {
      return snapshot;
    }
  }
  return null;
}
