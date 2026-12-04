// SPDX-License-Identifier: Apache-2.0
// Ports for export and import of gated artifacts.

import type { ApprovalGate, Tx, UseCaseContext } from '@ambrosio/app-kit';
import type { Iso8601, Page, Result } from '@ambrosio/kernel';
import type { ExportVisibility } from '@ambrosio/domain-platform';
import type { BagLayer, Classification } from '@ambrosio/schemas';

export type ExportRecordMaxClassification = 'public' | 'internal' | 'confidential';

/** Persisted export metadata; paths only, no exported text in the row. */
export interface ExportRecordRow {
  readonly id: string;
  readonly workspaceId: string;
  readonly kind: string;
  readonly format: string;
  readonly path: string;
  readonly contentHash: string;
  readonly maxClassification: ExportRecordMaxClassification;
  readonly redactionReport: unknown;
  readonly approvalId: string | null;
  readonly createdAt: Iso8601;
}

export interface ExportRepository {
  insert(
    tx: Tx,
    row: Omit<ExportRecordRow, 'createdAt'> & { readonly createdAt?: Iso8601 },
  ): Promise<void>;
  list(
    tx: Tx,
    workspaceId: string,
    limit: number,
    afterCursor: string | null,
  ): Promise<Result<Page<ExportRecordRow>>>;
}

export interface ExportArtifact {
  readonly id: string;
  readonly workspaceId: string;
  readonly classification: Classification;
  readonly visibility: BagLayer;
  /** Redacted or safe text fields for export; never restricted content. */
  readonly fields: Readonly<Record<string, string>>;
}

/** Collects candidate export rows for a request. */
export interface ExportSource {
  loadForExport(
    ctx: UseCaseContext,
    request: CreateExportRequest,
  ): Promise<Result<readonly ExportArtifact[]>>;
}

export interface ExportWritePayload {
  readonly markdown: string;
  readonly jsonlLines: readonly string[];
}

export interface ExportWriter {
  writeExport(
    ctx: UseCaseContext,
    relativePathPrefix: string,
    payload: ExportWritePayload,
  ): Promise<
    Result<{ readonly mdPath: string; readonly jsonlPath: string; readonly contentHash: string }>
  >;
}

/** Reads an import archive and records; verification uses manifest digests. */
export interface ImportReader {
  openArchive(
    ctx: UseCaseContext,
    request: ImportArchiveRequest,
  ): Promise<
    Result<{
      readonly records: readonly ImportRecord[];
      readonly manifestSha256: Record<string, string>;
    }>
  >;
}

export interface ImportRecord {
  readonly schemaId: string;
  readonly payload: unknown;
}

export type ImportDraftKind = 'ticket' | 'proposal' | 'other';

export interface ImportDraft {
  readonly kind: ImportDraftKind;
  readonly payload: unknown;
}

/** Receives validated, scanned artifacts as drafts or proposals only. */
export interface ImportSink {
  acceptDrafts(tx: Tx, drafts: readonly ImportDraft[]): Promise<void>;
}

export interface CreateExportRequest {
  readonly kind: ExportRecordRow['kind'];
  readonly targetVisibility: ExportVisibility;
  readonly approvalId?: string;
  readonly itemFilter?: { readonly ids?: readonly string[] };
}

export interface ExportPageRequest {
  readonly limit?: number;
  readonly cursor?: string;
}

export interface ImportArchiveRequest {
  readonly path: string;
  /** Digest of the archive manifest itself; the ImportReader adapter enforces it on open. */
  readonly expectedManifestSha256?: string;
}

/** Scans text for configured organization identifiers before public export. */
export interface IdentifierFinding {
  readonly path: string;
  readonly patternId: string;
}

export interface IdentifierScanner {
  scanExportText(text: string): Promise<Result<readonly IdentifierFinding[]>>;
}

export interface ExportPorts {
  readonly exports: ExportRepository;
  readonly source: ExportSource;
  readonly writer: ExportWriter;
  readonly importReader: ImportReader;
  readonly importSink: ImportSink;
  readonly approvals: ApprovalGate;
  readonly identifierScanner: IdentifierScanner;
}

export interface ImportPorts {
  readonly importReader: ImportReader;
  readonly importSink: ImportSink;
}
