// SPDX-License-Identifier: Apache-2.0
// Ports for ecosystem audit, apply, baseline and smoke verification.

import type { ApprovalGate, Tx, UseCaseContext } from '@ambrosio/app-kit';
import type { Iso8601, Result } from '@ambrosio/kernel';
import type {
  ApplyPlan,
  DecisionInput,
  EcosystemDrift,
  EcosystemLock,
  EcosystemMoveDestination,
  EcosystemScanItem,
  ValidateDecisionContext,
} from '@ambrosio/domain-platform';
import type {
  EcosystemDecision,
  EcosystemItemKind,
  EcosystemManifestEntry,
  EcosystemOwner,
  EcosystemScope,
  EcosystemTool,
} from '@ambrosio/schemas';

/** Fixed smoke-task identifiers for purge verification (read-only probes). */
export type SmokeTaskId =
  | 'read_only_code_question'
  | 'small_edit_in_test_repo'
  | 'ticket_lookup'
  | 'glean_search'
  | 'skill_invocation';

/** Persisted ecosystem scan and items; no file contents or secret values in rows. */
export interface EcosystemScanRow {
  readonly id: string;
  readonly status: 'running' | 'completed' | 'failed';
  readonly startedAt: Iso8601;
  readonly finishedAt: Iso8601 | null;
  readonly manifestHash: string | null;
  readonly report: unknown;
}

export interface EcosystemItemRow {
  readonly id: string;
  readonly scanId: string;
  readonly path: string;
  readonly kind: EcosystemItemKind;
  readonly tool: EcosystemTool | null;
  readonly scope: EcosystemScope | null;
  readonly owner: EcosystemOwner | null;
  readonly bytes: number | null;
  readonly alwaysOnTokens: number | null;
  readonly onDemandTokens: number | null;
  readonly contentHash: string | null;
  readonly duplicateGroup: string | null;
  readonly mcpWriteTools: readonly string[] | null;
  readonly lastModified: Iso8601 | null;
  readonly decision: EcosystemDecision | null;
  /** Set when decision is merge; otherwise null. */
  readonly mergeInto: string | null;
  /** JSON-encoded {@link EcosystemMoveDestination} when decision is move; otherwise null. */
  readonly moveDestinationJson: string | null;
}

export interface EcosystemRepository {
  insertScan(tx: Tx, row: Omit<EcosystemScanRow, 'id'> & { readonly id: string }): Promise<void>;
  updateScan(
    tx: Tx,
    scanId: string,
    patch: Partial<Pick<EcosystemScanRow, 'status' | 'finishedAt' | 'manifestHash' | 'report'>>,
  ): Promise<void>;
  insertItems(tx: Tx, items: readonly EcosystemItemRow[]): Promise<void>;
  findLatestScan(tx: Tx): Promise<EcosystemScanRow | null>;
  findScanById(tx: Tx, scanId: string): Promise<EcosystemScanRow | null>;
  /** Completed scans in reverse chronological order (for before/after measure comparison). */
  listRecentCompletedScans(tx: Tx, limit: number): Promise<readonly EcosystemScanRow[]>;
  loadItemsForScan(tx: Tx, scanId: string): Promise<readonly EcosystemItemRow[]>;
  updateItemDecision(
    tx: Tx,
    scanId: string,
    path: string,
    patch: {
      readonly decision: EcosystemDecision | null;
      readonly mergeInto: string | null;
      readonly moveDestinationJson: string | null;
    },
  ): Promise<void>;
  recordBackup(tx: Tx, scanId: string, archiveId: string, manifestSha256: string): Promise<void>;
  getBackupManifest(
    tx: Tx,
    scanId: string,
  ): Promise<{ readonly archiveId: string; readonly manifestSha256: string } | null>;
  recordApplyResult(
    tx: Tx,
    scanId: string,
    appliedPaths: readonly string[],
    failedPath: string | null,
  ): Promise<void>;
  /** Items an approved apply archived under `archive/<date>/`, in apply order. */
  archivedItemsForDate(tx: Tx, date: string): Promise<readonly RestoreOperation[]>;
  /** Sets items at the given original paths back to `kept` after a restore. */
  markRestored(tx: Tx, paths: readonly string[]): Promise<void>;
  loadVerifyResults(
    tx: Tx,
    scanId: string,
    phase: 'before' | 'after',
  ): Promise<readonly SmokeTaskResultRow[] | null>;
  storeVerifyResults(
    tx: Tx,
    scanId: string,
    phase: 'before' | 'after',
    results: readonly SmokeTaskResultRow[],
  ): Promise<void>;
}

export interface SmokeTaskResultRow {
  readonly taskId: SmokeTaskId;
  readonly ok: boolean;
  readonly durationMs: number;
  readonly detail: string;
}

/** Read-only filesystem scan; returns items without persisting. */
export interface EcosystemScanner {
  scan(ctx: UseCaseContext): Promise<Result<readonly EcosystemScanItem[]>>;
}

export interface RestoreOperation {
  readonly archivePath: string;
  readonly originalPath: string;
  readonly expectedSha256: string;
}

/** Writes encrypted backup of scanned paths; returns archive id and manifest digest. */
export interface EcosystemBackup {
  create(
    ctx: UseCaseContext,
    scanId: string,
    items: readonly EcosystemScanItem[],
  ): Promise<Result<{ readonly archiveId: string; readonly manifestSha256: string }>>;
  /** Verifies a file, archived or restored, matches the archive manifest (byte identity). */
  verifyRestoredDigest(path: string, expectedSha256: string): Promise<Result<void>>;
}

export interface EcosystemMoveResult {
  readonly ok: boolean;
  readonly errorMessage?: string;
}

/**
 * Moves files to archive paths and restores from archive; no delete API. `restore` applies the
 * same allowed-root check to its target that `move` applies to its source.
 */
export interface EcosystemMover {
  move(from: string, to: string): Promise<EcosystemMoveResult>;
  restore(fromArchivePath: string, toOriginalPath: string): Promise<EcosystemMoveResult>;
}

/** Stores ecosystem.lock.yaml in the personal pack. */
export interface LockfileStore {
  writeLockfile(ctx: UseCaseContext, yaml: string): Promise<Result<void>>;
  readLockfile(ctx: UseCaseContext): Promise<Result<string>>;
}

export interface SmokeTaskRunRequest {
  readonly taskId: SmokeTaskId;
}

export interface SmokeTaskRunResult {
  readonly taskId: SmokeTaskId;
  readonly ok: boolean;
  readonly durationMs: number;
  readonly detail: string;
}

/** Runs fixed smoke tasks for verify-before/after. */
export interface SmokeTaskRunner {
  run(ctx: UseCaseContext, request: SmokeTaskRunRequest): Promise<SmokeTaskRunResult>;
}

export interface EcosystemPorts {
  readonly ecosystem: EcosystemRepository;
  readonly scanner: EcosystemScanner;
  readonly backup: EcosystemBackup;
  readonly mover: EcosystemMover;
  readonly lockfile: LockfileStore;
  readonly smoke: SmokeTaskRunner;
  readonly approvals: ApprovalGate;
}

export type {
  ApplyPlan,
  DecisionInput,
  EcosystemDrift,
  EcosystemLock,
  EcosystemMoveDestination,
  EcosystemScanItem,
  ValidateDecisionContext,
};
export type { EcosystemManifestEntry };
