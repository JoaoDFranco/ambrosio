// SPDX-License-Identifier: Apache-2.0
// In-memory ports for ecosystem, export, import and health tests.

import type {
  ApprovalConsumeRequest,
  ApprovalGate,
  ApprovalReceipt,
  Tx,
  UseCaseContext,
} from '@ambrosio/app-kit';
import type { EcosystemScanItem } from '@ambrosio/domain-platform';
import { hashPayload, toIso } from '@ambrosio/kernel';
import type { Iso8601, Page, Result } from '@ambrosio/kernel';
import { appError, decodeCursor, encodeCursor, clampLimit, err, ok } from '@ambrosio/kernel';
import type { EcosystemDecision } from '@ambrosio/schemas';
import type {
  CreateExportRequest,
  ExportArtifact,
  ExportRecordRow,
  ExportRepository,
  ExportWritePayload,
  ExportSource,
  ExportWriter,
  IdentifierFinding,
  IdentifierScanner,
  ImportReader,
  ImportSink,
  ImportArchiveRequest,
  ImportRecord,
  ImportDraft,
} from '../ports/exports';
import type {
  EcosystemBackup,
  EcosystemItemRow,
  EcosystemMover,
  EcosystemMoveResult,
  EcosystemRepository,
  EcosystemScanner,
  LockfileStore,
  RestoreOperation,
  SmokeTaskRunRequest,
  SmokeTaskRunResult,
  SmokeTaskRunner,
  SmokeTaskResultRow,
} from '../ports/ecosystem';
import type { EcosystemScanRow } from '../ports/ecosystem';
import type { SmokeTaskId } from '../ports/ecosystem';
import type { HealthCheck, HealthProbes, SchemaVersionProbeResult } from '../ports/health';

export class FakeEcosystemRepository implements EcosystemRepository {
  readonly scans = new Map<string, EcosystemScanRow>();
  private readonly itemsByScan = new Map<string, EcosystemItemRow[]>();
  private readonly verify = new Map<string, readonly SmokeTaskResultRow[]>();
  private readonly archived = new Map<string, readonly RestoreOperation[]>();
  readonly restoredPaths: string[] = [];
  private readonly backups = new Map<
    string,
    { readonly archiveId: string; readonly manifestSha256: string }
  >();

  insertScan(tx: Tx, row: EcosystemScanRow): Promise<void> {
    void tx;
    this.scans.set(row.id, row);
    return Promise.resolve();
  }

  updateScan(
    tx: Tx,
    scanId: string,
    patch: Partial<Pick<EcosystemScanRow, 'status' | 'finishedAt' | 'manifestHash' | 'report'>>,
  ): Promise<void> {
    void tx;
    const row = this.scans.get(scanId);
    if (row === undefined) {
      return Promise.resolve();
    }
    this.scans.set(scanId, { ...row, ...patch });
    return Promise.resolve();
  }

  insertItems(tx: Tx, items: readonly EcosystemItemRow[]): Promise<void> {
    void tx;
    if (items.length === 0) {
      return Promise.resolve();
    }
    const scanId = items[0]?.scanId;
    if (scanId === undefined) {
      return Promise.resolve();
    }
    const existing = this.itemsByScan.get(scanId) ?? [];
    this.itemsByScan.set(scanId, [...existing, ...items]);
    return Promise.resolve();
  }

  findLatestScan(tx: Tx): Promise<EcosystemScanRow | null> {
    void tx;
    let best: EcosystemScanRow | null = null;
    for (const row of this.scans.values()) {
      if (best === null || row.startedAt > best.startedAt) {
        best = row;
      }
    }
    return Promise.resolve(best);
  }

  findScanById(tx: Tx, scanId: string): Promise<EcosystemScanRow | null> {
    void tx;
    return Promise.resolve(this.scans.get(scanId) ?? null);
  }

  listRecentCompletedScans(tx: Tx, limit: number): Promise<readonly EcosystemScanRow[]> {
    void tx;
    const rows = [...this.scans.values()]
      .filter((s) => s.status === 'completed')
      .sort((a, b) => (a.startedAt < b.startedAt ? 1 : -1));
    return Promise.resolve(rows.slice(0, limit));
  }

  loadItemsForScan(tx: Tx, scanId: string): Promise<readonly EcosystemItemRow[]> {
    void tx;
    return Promise.resolve(this.itemsByScan.get(scanId) ?? []);
  }

  updateItemDecision(
    tx: Tx,
    scanId: string,
    path: string,
    patch: {
      readonly decision: EcosystemDecision | null;
      readonly mergeInto: string | null;
      readonly moveDestinationJson: string | null;
    },
  ): Promise<void> {
    void tx;
    const list = this.itemsByScan.get(scanId);
    if (list === undefined) {
      return Promise.resolve();
    }
    const next = list.map((row) => (row.path === path ? { ...row, ...patch } : row));
    this.itemsByScan.set(scanId, [...next]);
    return Promise.resolve();
  }

  recordBackup(tx: Tx, scanId: string, archiveId: string, manifestSha256: string): Promise<void> {
    void tx;
    this.backups.set(scanId, { archiveId, manifestSha256 });
    return Promise.resolve();
  }

  getBackupManifest(
    tx: Tx,
    scanId: string,
  ): Promise<{ readonly archiveId: string; readonly manifestSha256: string } | null> {
    void tx;
    return Promise.resolve(this.backups.get(scanId) ?? null);
  }

  recordApplyResult(
    tx: Tx,
    _scanId: string,
    _appliedPaths: readonly string[],
    _failedPath: string | null,
  ): Promise<void> {
    void tx;
    void _scanId;
    void _appliedPaths;
    void _failedPath;
    return Promise.resolve();
  }

  setArchivedItems(date: string, operations: readonly RestoreOperation[]): void {
    this.archived.set(date, operations);
  }

  archivedItemsForDate(tx: Tx, date: string): Promise<readonly RestoreOperation[]> {
    void tx;
    return Promise.resolve(this.archived.get(date) ?? []);
  }

  markRestored(tx: Tx, paths: readonly string[]): Promise<void> {
    void tx;
    this.restoredPaths.push(...paths);
    return Promise.resolve();
  }

  loadVerifyResults(
    tx: Tx,
    scanId: string,
    phase: 'before' | 'after',
  ): Promise<readonly SmokeTaskResultRow[] | null> {
    void tx;
    return Promise.resolve(this.verify.get(`${scanId}:${phase}`) ?? null);
  }

  storeVerifyResults(
    tx: Tx,
    scanId: string,
    phase: 'before' | 'after',
    results: readonly SmokeTaskResultRow[],
  ): Promise<void> {
    void tx;
    this.verify.set(`${scanId}:${phase}`, results);
    return Promise.resolve();
  }
}

export class FakeEcosystemScanner implements EcosystemScanner {
  items: readonly EcosystemScanItem[] = [];

  scan(_ctx: UseCaseContext): Promise<Result<readonly EcosystemScanItem[]>> {
    void _ctx;
    return Promise.resolve(ok([...this.items]));
  }
}

export class FakeEcosystemBackup implements EcosystemBackup {
  private readonly digests = new Map<string, string>();

  create(
    _ctx: UseCaseContext,
    scanId: string,
    items: readonly EcosystemScanItem[],
  ): Promise<Result<{ readonly archiveId: string; readonly manifestSha256: string }>> {
    void _ctx;
    const archiveId = `bk_${scanId}`;
    const manifestSha256 = hashPayload(items.map((i) => ({ p: i.entry.path, h: i.contentHash })));
    return Promise.resolve(ok({ archiveId, manifestSha256 }));
  }

  setDigest(path: string, sha256: string): void {
    this.digests.set(path, sha256);
  }

  verifyRestoredDigest(path: string, expectedSha256: string): Promise<Result<void>> {
    const actual = this.digests.get(path);
    if (actual !== expectedSha256) {
      return Promise.resolve(
        err(appError('invariant_violated', 'digest mismatch', { path, expectedSha256 })),
      );
    }
    return Promise.resolve(ok(undefined));
  }
}

export class FakeEcosystemMover implements EcosystemMover {
  shouldFailPath: string | null = null;
  readonly moves: { readonly from: string; readonly to: string }[] = [];
  readonly restores: { readonly from: string; readonly to: string }[] = [];

  move(from: string, to: string): Promise<EcosystemMoveResult> {
    this.moves.push({ from, to });
    if (this.shouldFailPath === from) {
      return Promise.resolve({ ok: false, errorMessage: 'move failed' });
    }
    return Promise.resolve({ ok: true });
  }

  restore(fromArchivePath: string, toOriginalPath: string): Promise<EcosystemMoveResult> {
    this.restores.push({ from: fromArchivePath, to: toOriginalPath });
    return Promise.resolve({ ok: true });
  }
}

export class FakeLockfileStore implements LockfileStore {
  content = '';

  writeLockfile(_ctx: UseCaseContext, yaml: string): Promise<Result<void>> {
    void _ctx;
    this.content = yaml;
    return Promise.resolve(ok(undefined));
  }

  readLockfile(_ctx: UseCaseContext): Promise<Result<string>> {
    void _ctx;
    return Promise.resolve(ok(this.content));
  }
}

export class FakeSmokeTaskRunner implements SmokeTaskRunner {
  durations: Readonly<Partial<Record<SmokeTaskId, number>>> = {};
  shouldHang = false;

  run(_ctx: UseCaseContext, request: SmokeTaskRunRequest): Promise<SmokeTaskRunResult> {
    void _ctx;
    if (this.shouldHang) {
      return new Promise(() => undefined);
    }
    const durationMs = this.durations[request.taskId] ?? 1;
    return Promise.resolve({
      taskId: request.taskId,
      ok: true,
      durationMs,
      detail: 'ok',
    });
  }
}

export class FakeExportRepository implements ExportRepository {
  readonly rows = new Map<string, ExportRecordRow>();

  insert(
    tx: Tx,
    row: Omit<ExportRecordRow, 'createdAt'> & { readonly createdAt?: Iso8601 },
  ): Promise<void> {
    void tx;
    const createdAt: Iso8601 = row.createdAt ?? new Date().toISOString();
    this.rows.set(row.id, { ...row, createdAt });
    return Promise.resolve();
  }

  list(
    tx: Tx,
    workspaceId: string,
    limit: number,
    afterCursor: string | null,
  ): Promise<Result<Page<ExportRecordRow>>> {
    void tx;
    const safe = clampLimit(limit);
    let items = [...this.rows.values()].filter((r) => r.workspaceId === workspaceId);
    items.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
    if (afterCursor !== null) {
      const decoded = decodeCursor(afterCursor);
      if (!decoded.ok) {
        return Promise.resolve(decoded);
      }
      const pos = decoded.value;
      const afterId =
        typeof pos === 'object' && pos !== null && 'id' in pos && typeof pos.id === 'string'
          ? pos.id
          : undefined;
      if (afterId !== undefined) {
        const idx = items.findIndex((r) => r.id === afterId);
        items = idx >= 0 ? items.slice(idx + 1) : items;
      }
    }
    const slice = items.slice(0, safe);
    const last = slice[slice.length - 1];
    const next = items.length > safe && last !== undefined ? encodeCursor({ id: last.id }) : null;
    return Promise.resolve(ok({ items: slice, nextCursor: next }));
  }
}

export class FakeExportSource implements ExportSource {
  artifacts: readonly ExportArtifact[] = [];

  loadForExport(
    _ctx: UseCaseContext,
    _request: CreateExportRequest,
  ): Promise<Result<readonly ExportArtifact[]>> {
    void _ctx;
    void _request;
    return Promise.resolve(ok([...this.artifacts]));
  }
}

export class FakeExportWriter implements ExportWriter {
  lastPaths: { readonly md: string; readonly jsonl: string } | null = null;
  lastPayload: ExportWritePayload | null = null;

  writeExport(
    _ctx: UseCaseContext,
    relativePathPrefix: string,
    payload: ExportWritePayload,
  ): Promise<
    Result<{ readonly mdPath: string; readonly jsonlPath: string; readonly contentHash: string }>
  > {
    void _ctx;
    const base = `~/.ambrosio/exports/${relativePathPrefix}`;
    const mdPath = `${base}/export.md`;
    const jsonlPath = `${base}/export.jsonl`;
    this.lastPaths = { md: mdPath, jsonl: jsonlPath };
    this.lastPayload = payload;
    const contentHash = hashPayload({ md: payload.markdown, jsonl: payload.jsonlLines });
    return Promise.resolve(ok({ mdPath, jsonlPath, contentHash }));
  }
}

export class FakeImportReader implements ImportReader {
  data: {
    readonly records: readonly ImportRecord[];
    readonly manifestSha256: Record<string, string>;
  } = { records: [], manifestSha256: {} };
  lastRequest: ImportArchiveRequest | null = null;

  openArchive(
    _ctx: UseCaseContext,
    request: ImportArchiveRequest,
  ): Promise<
    Result<{
      readonly records: readonly ImportRecord[];
      readonly manifestSha256: Record<string, string>;
    }>
  > {
    void _ctx;
    this.lastRequest = request;
    return Promise.resolve(ok(this.data));
  }
}

export class FakeImportSink implements ImportSink {
  accepted: ImportDraft[] = [];

  acceptDrafts(tx: Tx, drafts: readonly ImportDraft[]): Promise<void> {
    void tx;
    this.accepted = [...drafts];
    return Promise.resolve();
  }
}

export class FakeIdentifierScanner implements IdentifierScanner {
  findings: IdentifierFinding[] = [];
  readonly scannedTexts: string[] = [];

  scanExportText(text: string): Promise<Result<readonly IdentifierFinding[]>> {
    this.scannedTexts.push(text);
    return Promise.resolve(ok([...this.findings]));
  }
}

export class FakeHealthProbes implements HealthProbes {
  databaseOk = true;
  schemaMatches = true;
  schemaReachable = true;
  jobCheck: HealthCheck = { id: 'jobs', label: 'jobs', status: 'ok', detail: 'ok' };
  sweepCheck: HealthCheck = { id: 'sweep', label: 'sweep', status: 'ok', detail: 'ok' };
  dreamCheck: HealthCheck = { id: 'dream', label: 'dream', status: 'ok', detail: 'ok' };
  prSyncCheck: HealthCheck = { id: 'pr_sync', label: 'pr_sync', status: 'ok', detail: 'ok' };
  cursorCheck: HealthCheck = { id: 'cursor_cli', label: 'cursor', status: 'ok', detail: 'ok' };
  secretsCheck: HealthCheck = { id: 'secrets', label: 'secrets', status: 'ok', detail: 'ok' };

  databaseReachable(): Promise<Result<void>> {
    if (!this.databaseOk) {
      return Promise.resolve(err(appError('unavailable', 'db down')));
    }
    return Promise.resolve(ok(undefined));
  }

  schemaVersion(_expected: string): Promise<Result<SchemaVersionProbeResult>> {
    void _expected;
    return Promise.resolve(
      ok({
        reachable: this.schemaReachable,
        matchesExpected: this.schemaMatches,
        detail: this.schemaMatches ? 'ok' : 'wrong version',
      }),
    );
  }

  jobFailuresAndQueueDepth(): Promise<Result<HealthCheck>> {
    return Promise.resolve(ok(this.jobCheck));
  }

  lastSweep(): Promise<Result<HealthCheck>> {
    return Promise.resolve(ok(this.sweepCheck));
  }

  dreamOutcome(): Promise<Result<HealthCheck>> {
    return Promise.resolve(ok(this.dreamCheck));
  }

  prSyncOutcome(): Promise<Result<HealthCheck>> {
    return Promise.resolve(ok(this.prSyncCheck));
  }

  cursorCliPresent(): Promise<Result<HealthCheck>> {
    return Promise.resolve(ok(this.cursorCheck));
  }

  secretsPresentByName(): Promise<Result<HealthCheck>> {
    return Promise.resolve(ok(this.secretsCheck));
  }
}

/** Registers token ids against expected payload hashes; enforces single consume. */
export class HashBoundApprovalGate implements ApprovalGate {
  private readonly expectedById = new Map<string, string>();
  private readonly actionById = new Map<string, ApprovalConsumeRequest['action']>();
  private readonly consumed = new Set<string>();
  private readonly clock: { now: () => Date };

  constructor(clock: { now: () => Date }) {
    this.clock = clock;
  }

  /** When `action` is given, consuming the token under any other action fails. */
  register(id: string, payload: unknown, action?: ApprovalConsumeRequest['action']): void {
    this.expectedById.set(id, hashPayload(payload));
    if (action !== undefined) {
      this.actionById.set(id, action);
    }
  }

  consume(tx: Tx, request: ApprovalConsumeRequest): Promise<Result<ApprovalReceipt>> {
    void tx;
    if (request.approvalId === undefined) {
      return Promise.resolve(err(appError('approval_required', 'approval id is required')));
    }
    if (this.consumed.has(request.approvalId)) {
      return Promise.resolve(err(appError('approval_used', 'approval token was already consumed')));
    }
    const expected = this.expectedById.get(request.approvalId);
    if (expected === undefined) {
      return Promise.resolve(err(appError('approval_invalid', 'unknown approval token')));
    }
    const boundAction = this.actionById.get(request.approvalId);
    if (boundAction !== undefined && boundAction !== request.action) {
      return Promise.resolve(err(appError('approval_invalid', 'approval action mismatch')));
    }
    const actual = hashPayload(request.payload);
    if (actual !== expected) {
      return Promise.resolve(err(appError('approval_invalid', 'payload hash mismatch')));
    }
    this.consumed.add(request.approvalId);
    const consumedAt = toIso(this.clock.now());
    return Promise.resolve(
      ok({
        approvalId: request.approvalId,
        payloadHash: expected,
        consumedAt,
      }),
    );
  }
}

export function minimalScanItem(path: string, owner: 'me' | 'repo' = 'me'): EcosystemScanItem {
  return {
    entry: {
      path,
      kind: 'rule',
      tool: 'cursor',
      scope: 'global',
      owner,
      bytes: 10,
      alwaysOnTokens: 0,
      onDemandTokens: 5,
      duplicateGroup: null,
      mcpWriteTools: null,
      lastModified: '2026-01-01',
      decision: null,
    },
    contentHash: 'abc',
    trackedInGit: owner === 'repo',
    lastUsedAt: null,
  };
}

export function minimalSkillScanItem(path: string, owner: 'me' | 'repo' = 'me'): EcosystemScanItem {
  return {
    entry: {
      path,
      kind: 'skill',
      tool: 'cursor',
      scope: 'global',
      owner,
      bytes: 10,
      alwaysOnTokens: 0,
      onDemandTokens: 5,
      duplicateGroup: null,
      mcpWriteTools: null,
      lastModified: '2026-01-01',
      decision: null,
    },
    contentHash: 'skill-hash',
    trackedInGit: owner === 'repo',
    lastUsedAt: null,
  };
}
